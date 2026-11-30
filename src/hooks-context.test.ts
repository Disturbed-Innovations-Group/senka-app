/**
 * Context hooks (session-start, prompt-submit): real child processes, and one
 * real daemon whose provider records the system prompt it was handed -- the
 * only place where "the hook's text reached the worker" can be measured.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execPath } from 'node:process';
import { consult, contextFromHooks, load, type HookConfig } from './hooks.ts';
import { splitSystem } from './cache-boundary.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

async function script(dir: string, name: string, body: string): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, body, 'utf8');
  return p;
}

const READ_STDIN = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s);";

test('context hooks add their text per event, in order, and say nothing for {}', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hctx-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const start = await script(dir, 'start.mjs', `${READ_STDIN}console.log(JSON.stringify({context:'START in '+r.workDir}))})`);
  const each = await script(dir, 'each.mjs', `${READ_STDIN}console.log(JSON.stringify({context:'PROMPT was '+r.prompt}))})`);
  const quiet = await script(dir, 'quiet.mjs', `${READ_STDIN}console.log('{}')})`);
  const hooks: HookConfig[] = [
    { name: 'start', event: 'session-start', command: execPath, args: [start], timeoutMs: 10_000 },
    { name: 'each', event: 'prompt-submit', command: execPath, args: [each], timeoutMs: 10_000 },
    { name: 'quiet', event: 'prompt-submit', command: execPath, args: [quiet], timeoutMs: 10_000 },
  ];

  const first = await contextFromHooks(hooks, ['session-start', 'prompt-submit'], { workDir: 'C:/w', sessionId: 's', prompt: 'hello' });
  assert.deepEqual(first.failures, []);
  assert.ok(first.text.indexOf('START in C:/w') < first.text.indexOf('PROMPT was hello'), 'session-start first');
  assert.doesNotMatch(first.text, /quiet/, 'a hook with nothing to add adds no heading');

  const later = await contextFromHooks(hooks, ['prompt-submit'], { workDir: 'C:/w', sessionId: 's', prompt: 'again' });
  assert.doesNotMatch(later.text, /START/);
  assert.match(later.text, /PROMPT was again/);
});

test('a broken context hook is named in the prompt and returned, never dropped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hctx-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const crash = await script(dir, 'crash.mjs', "console.error('boom');process.exit(3)");
  const prose = await script(dir, 'prose.mjs', "console.log('not json')");
  const hang = await script(dir, 'hang.mjs', 'setTimeout(()=>{},60000)');
  const hooks: HookConfig[] = [
    { name: 'crash', event: 'prompt-submit', command: execPath, args: [crash], timeoutMs: 10_000 },
    { name: 'prose', event: 'prompt-submit', command: execPath, args: [prose], timeoutMs: 10_000 },
    { name: 'hang', event: 'prompt-submit', command: execPath, args: [hang], timeoutMs: 500 },
  ];
  const r = await contextFromHooks(hooks, ['prompt-submit'], { workDir: 'C:/w', sessionId: 's', prompt: 'x' });
  assert.equal(r.failures.length, 3);
  assert.match(r.failures[0] ?? '', /"crash".*exited 3: boom/);
  assert.match(r.failures[1] ?? '', /"prose".*not JSON/);
  assert.match(r.failures[2] ?? '', /"hang".*did not answer within 500ms/);
  assert.match(r.text, /# Hooks that did not run/);
});

test('a context hook never takes part in the tool gate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hctx-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const deny = await script(dir, 'deny.mjs', "console.log(JSON.stringify({decision:'deny',reason:'no'}))");
  const hooks: HookConfig[] = [{ name: 'ctx', event: 'prompt-submit', command: execPath, args: [deny], timeoutMs: 10_000 }];
  const r = await consult(hooks, { tool: 'write', input: { path: 'a' } }, { kind: 'allow' }, { workDir: dir, sessionId: 's' });
  assert.deepEqual(r, { decision: { kind: 'allow' }, verdicts: [] });
});

test('the hooks file: a misspelled event and tools on a context hook are refused at load', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hctx-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const f = join(dir, 'hooks.json');
  await writeFile(f, JSON.stringify([{ name: 'x', event: 'session_start', command: execPath }]), 'utf8');
  await assert.rejects(load(f), /event "session_start"; expected before-tool, session-start or prompt-submit/);
  await writeFile(f, JSON.stringify([{ name: 'x', event: 'prompt-submit', command: execPath, tools: ['write'] }]), 'utf8');
  await assert.rejects(load(f), /"tools" applies to before-tool hooks only/);
  await writeFile(f, JSON.stringify([{ name: 'x', event: 'prompt-submit', command: execPath }, { name: 'y', command: execPath }]), 'utf8');
  const ok = await load(f);
  assert.equal(ok[0]?.event, 'prompt-submit');
  assert.equal(ok[1]?.event, undefined, 'no event still means before-tool');
});

test('through a real daemon: session-start reaches the first turn only, after the cache boundary', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hctx-work-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-hctx-state-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const start = await script(stateRoot, 'start.mjs', `${READ_STDIN}console.log(JSON.stringify({context:'SESSION START MARKER'}))})`);
  const each = await script(stateRoot, 'each.mjs', `${READ_STDIN}console.log(JSON.stringify({context:'PROMPT MARKER '+r.prompt}))})`);
  const hooksFile = join(stateRoot, 'hooks.json');
  await writeFile(
    hooksFile,
    JSON.stringify([
      { name: 'start', event: 'session-start', command: execPath, args: [start], timeoutMs: 10_000 },
      { name: 'each', event: 'prompt-submit', command: execPath, args: [each], timeoutMs: 10_000 },
    ]),
    'utf8',
  );

  const seen: string[] = [];
  const recorder: Provider = {
    id: 'recorder',
    capabilities: [],
    async send(_messages, _tools, system): Promise<Turn> {
      seen.push(system);
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [recorder], system: 'test system', hooksConfigPath: hooksFile });
  const { port, close } = await daemon.start();
  t.after(close);
  const id = await new Store(stateRoot).create('hctx', dir, []);
  const turn = async (text: string, outcomes: number) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 200);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const raw = await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8').catch(() => '');
      if ((raw.match(/"t":"outcome"/g) ?? []).length >= outcomes) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail('the turn never finished');
  };

  await turn('first', 1);
  const firstSystem = seen[seen.length - 1] ?? '';
  assert.match(firstSystem, /SESSION START MARKER/);
  assert.match(firstSystem, /PROMPT MARKER first/);
  assert.doesNotMatch(splitSystem(firstSystem).stable, /MARKER/, 'hook text is after the cache boundary');

  await turn('second', 2);
  const secondSystem = seen[seen.length - 1] ?? '';
  assert.doesNotMatch(secondSystem, /SESSION START MARKER/, 'session-start runs once');
  assert.match(secondSystem, /PROMPT MARKER second/);
});

test('a context reply that is not exactly {context} is a failure, not "nothing to add"', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hctx-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const say = async (name: string, out: string) =>
    ({ name, event: 'prompt-submit' as const, command: execPath, args: [await script(dir, `${name}.mjs`, `console.log(${JSON.stringify(out)})`)], timeoutMs: 10_000 });
  const hooks: HookConfig[] = [await say('typo', '{"contxt":"x"}'), await say('list', '[]'), await say('nul', 'null'), await say('fine', '{}')];
  const r = await contextFromHooks(hooks, ['prompt-submit'], { workDir: 'C:/w', sessionId: 's', prompt: 'x' });
  assert.equal(r.failures.length, 3, r.failures.join(' | '));
  assert.match(r.failures[0] ?? '', /"typo".*unknown field contxt/);
  assert.match(r.failures[1] ?? '', /"list".*expected an object/);
  assert.match(r.failures[2] ?? '', /"nul".*expected an object/);
});
