/**
 * "Go on from this answer" through a real daemon
 * (docs/PLAN-grananje-razgovora.md): the proof is what the next worker is sent,
 * what the log still holds, and which folder the session works in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store, toMessages, fanoutRounds, type Record_ } from './state.ts';
import type { Message, Provider, Turn } from './providers.ts';

const text = (m: readonly Message[]): string => m.map((x) => (typeof x.content === 'string' ? x.content : '')).join('\n');
const done = (report: string): Turn => ({ text: '', toolCalls: [{ id: `d${Math.random()}`, name: 'done', input: { report } }], stop: 'tools' });

function git(dir: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

async function temp(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function start(providers: Provider[]) {
  const stateRoot = await temp('senka-pick-state-');
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(stateRoot);
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const records = async (id: string): Promise<readonly Record_[]> => (await new Store(stateRoot).load(id))!.records;
  const until = async (what: string, ok: () => Promise<boolean>) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await ok()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`never happened: ${what}`);
  };
  const stop = async () => {
    await close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { daemon, store, post, records, until, stop };
}

test('after ask all, only the chosen answer reaches a model -- on the next turn, after a reload and in a copy', async (t) => {
  const sent: string[] = [];
  // Alpha asks before it answers, so the run is carried on by a second `fanout` record.
  const alpha: Provider = {
    id: 'alpha',
    capabilities: [],
    async send(messages): Promise<Turn> {
      sent.push(text(messages));
      if (!text(messages).includes('BUDGET-IS-100')) {
        return { text: '', toolCalls: [{ id: 'q1', name: 'ask_owner', input: { kind: 'ambiguous-intent', problem: 'Budget unknown.', question: 'What is the budget' } }], stop: 'tools' };
      }
      return done('ALPHA-ANSWER');
    },
  };
  const beta: Provider = { id: 'beta', capabilities: [], async send(m) { sent.push(text(m)); return done('BETA-ANSWER'); } };
  const broken: Provider = { id: 'broken', capabilities: [], async send(): Promise<Turn> { throw new Error('down'); } };
  const sup: Provider = { id: 'sup', capabilities: [], async send(m) { sent.push(text(m)); return done('COMPARISON-MARKER'); } };
  const d = await start([alpha, beta, broken, sup]);
  t.after(d.stop);
  const id = await d.store.create('ask', await temp('senka-pick-w-'), []);

  await d.daemon.fanout(id, 'RESEARCH-QUESTION', 'consensus', ['alpha', 'beta', 'broken']);
  const fanoutAt = (await d.records(id)).find((r) => r.t === 'fanout')!.at;
  const pick = (provider: string, at = fanoutAt) => d.post(`/api/session/${id}/pick`, { fanoutAt: at, provider });
  assert.equal((await pick('beta')).status, 409, 'refused while the run waits for an answer');

  assert.equal((await d.post(`/api/session/${id}/send`, { text: 'BUDGET-IS-100' })).status, 200);
  await d.until('the comparison', async () => (await d.records(id)).some((r) => r.t === 'assistant' && r.provider.endsWith('(comparison)')));
  await d.until('the run is over', async () => (await pick('nobody')).status !== 409);
  assert.equal(fanoutRounds(await d.records(id)).length, 1, 'the carried-on run is one run');

  assert.equal((await pick('nobody')).status, 400);
  assert.equal((await pick('broken')).status, 400, 'a failed worker has nothing to go on from');
  assert.equal((await pick('beta', 'no-such-run')).status, 400);
  // The choice may change until the next message: the last one wins.
  assert.equal((await pick('beta')).status, 200);
  assert.equal((await pick('alpha')).status, 200);
  const chosen = await pick('beta');
  assert.equal(chosen.status, 200, await chosen.clone().text());

  const hidden = /ALPHA-ANSWER|COMPARISON-MARKER|What is the budget/;
  const reloaded = toMessages((await new Store(d.store.root).load(id))!);
  assert.match(text(reloaded), /BETA-ANSWER/);
  assert.match(text(reloaded), /RESEARCH-QUESTION[\s\S]*BUDGET-IS-100/, 'what the person said stays');
  assert.doesNotMatch(JSON.stringify(reloaded), hidden);
  const raw = JSON.stringify(await d.records(id));
  assert.match(raw, /ALPHA-ANSWER/, 'the log keeps every answer');
  assert.match(raw, /COMPARISON-MARKER/);

  sent.length = 0;
  await d.daemon.send(id, 'NEXT-STEP', 'alpha');
  assert.ok(sent.some((s) => s.includes('NEXT-STEP') && s.includes('BETA-ANSWER')), 'the next turn goes on from the chosen answer');
  for (const s of sent) assert.doesNotMatch(s, hidden);
  assert.equal((await pick('alpha')).status, 409, 'no changing it once a message followed');

  const toAt = (await d.records(id)).find((r) => r.t === 'user' && r.text === 'NEXT-STEP')!.at;
  const copy = (await (await d.post(`/api/session/${id}/copy`, { toAt })).json()) as { id: string };
  const copied = text(toMessages((await d.store.load(copy.id))!));
  assert.match(copied, /BETA-ANSWER/);
  assert.doesNotMatch(copied, hidden);
});

test('after a fan-out run the session moves to the chosen worker\'s code and every branch stays', async (t) => {
  const repo = join(await temp('senka-pick-r-'), 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  await writeFile(join(repo, 'f.txt'), 'base');
  git(repo, ['add', 'f.txt']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const writer = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages): Promise<Turn> {
      if (messages.some((m) => m.role === 'tool')) return done(`${id} wrote`);
      return { text: '', toolCalls: [{ id: `w-${id}`, name: 'write', input: { path: 'f.txt', content: id } }], stop: 'tools' };
    },
  });
  const d = await start([writer('alpha'), writer('beta')]);
  t.after(d.stop);
  const id = await d.store.create('fan', repo, [], false, true, false);

  await d.daemon.fanout(id, 'change f.txt', 'fanout', ['alpha', 'beta']);
  const log = await d.records(id);
  const fanoutAt = log.find((r) => r.t === 'fanout')!.at;
  const branches = log.flatMap((r) => (r.t === 'worker' && r.branch !== undefined ? [[r.provider, r.branch] as const] : []));
  assert.equal(branches.length, 2, JSON.stringify(log.filter((r) => r.t === 'worker')));
  const of = Object.fromEntries(branches);

  // The copy cut after the run: choosing there must not hand it the original's worker folder.
  await d.store.append(id, { t: 'user', at: new Date().toISOString(), text: 'later' });
  const toAt = (await d.records(id)).find((r) => r.t === 'user' && r.text === 'later')!.at;
  const copy = (await (await d.post(`/api/session/${id}/copy`, { toAt })).json()) as { id: string };
  const theirs = (await (await d.post(`/api/session/${copy.id}/pick`, { fanoutAt, provider: 'beta' })).json()) as { workDir: string; branch: string; uncommittedLeft: number; leftFrom: string };
  assert.equal(theirs.uncommittedLeft, 1);
  assert.equal(theirs.leftFrom, 'worker');
  const repeat = await d.post(`/api/session/${copy.id}/pick`, { fanoutAt, provider: 'beta' });
  assert.equal(repeat.status, 200);
  const again = (await repeat.json()) as { workDir: string; branch: string; unchanged: boolean };
  assert.equal(again.workDir, theirs.workDir, 'the same choice reuses the copy’s working folder');
  assert.equal(again.branch, theirs.branch);
  assert.equal(again.unchanged, true, 'a repeat does not announce the old file count again');
  assert.notEqual(theirs.branch, of['beta'], JSON.stringify(theirs));
  assert.ok(theirs.workDir, JSON.stringify(theirs));
  assert.equal(await readFile(join(theirs.workDir, 'f.txt'), 'utf8'), 'base', 'the copy starts from saved code');
  await writeFile(join(theirs.workDir, 'f.txt'), 'changed in the copy');
  // Take the stand-in message back out, so the original may still choose.
  await d.store.append(id, { t: 'rewind', at: new Date().toISOString(), toAt, restored: [], removed: [] });

  const res = await d.post(`/api/session/${id}/pick`, { fanoutAt, provider: 'beta' });
  const body = (await res.json()) as { workDir: string; branch: string };
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.branch, of['beta']);
  assert.equal(await readFile(join(body.workDir, 'f.txt'), 'utf8'), 'beta');
  const snap = (await d.store.load(id))!;
  assert.equal(snap.movedTo?.branch, of['beta']);
  assert.equal(await readFile(join(repo, 'f.txt'), 'utf8'), 'base');
  const listed = git(repo, ['branch', '--list', '--format=%(refname:short)']).split('\n');
  for (const b of Object.values(of)) assert.ok(listed.includes(b), `${b} is kept`);
  assert.ok(existsSync(body.workDir));
});
