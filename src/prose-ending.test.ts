/**
 * A prose answer after edits is a claim of completion, and is gated like one.
 *
 * Until 2026-09-25 a model that answered with no tool call ended the run as
 * `done` -- skipping the proof gate, which was bound to the `done` TOOL, and
 * letting "next: phase 2" stand as a finished run. Claude Code on this machine
 * closes the same hole with `~/.claude/hooks/no-silent-stop.ps1`; these tests
 * pin Senka's equivalent.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { unkeptPromise } from './stop-promise.ts';
import type { Provider, Turn, Message } from './providers.ts';

async function repoWithProof(exitCode: number, prints = 'nothing'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-prose-'));
  await writeFile(join(dir, 'probe.js'), `console.log(${JSON.stringify(prints)});\nprocess.exit(${exitCode});\n`, 'utf8');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'p', scripts: { proof: 'node probe.js' } }), 'utf8');
  return dir;
}

const write = (): Turn => ({
  text: '',
  toolCalls: [{ id: `w${Math.random().toString(36).slice(2, 7)}`, name: 'write', input: { path: 'a.txt', content: 'x' } }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

/** Plays the turns in order; the last one repeats. Records what it was sent. */
function scripted(turns: readonly Turn[], seen: Message[][] = []): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      const t = turns[Math.min(i, turns.length - 1)]!;
      i++;
      return t;
    },
  };
}

test('a promise of later work after edits is refused once, then the run continues', async () => {
  const dir = await repoWithProof(0);
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([write(), prose('Faza 1 gotova. Javiću kad prođe build.'), prose('Sve gotovo, build je zelen.')], seen),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
  });

  assert.equal(out.status, 'done');
  assert.equal(out.report, 'Sve gotovo, build je zelen.', 'the ending that counts is the one after the refusal');
  const last = seen[seen.length - 1]!;
  assert.ok(last.some((m) => m.role === 'user' && m.content.includes('cannot be kept')), 'the model was told why');
});

test('the promise check fires only once, so it cannot spin the run -- but the second promise is SAID', async () => {
  const dir = await repoWithProof(0);
  const errors: string[] = [];
  const out = await runAgentLoop({
    provider: scripted([write(), prose('javiću ti'), prose('javiću ti opet')]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    maxSteps: 10,
    onEvent: (e) => {
      if (e.type === 'error') errors.push(e.detail);
    },
  });
  assert.equal(out.status, 'done');
  assert.ok(out.steps <= 3, `ended promptly, took ${out.steps} steps`);
  assert.ok(errors.some((d) => /still promises later work/.test(d)), 'not accepted quietly');
});

test('a prose ending after edits runs the proof, and a failure keeps the run going', async () => {
  const dir = await repoWithProof(1, 'TypeError: boom');
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([write(), prose('Gotovo.')], seen),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });

  assert.notEqual(out.status, 'done', 'an unproven prose claim is never accepted');
  assert.equal(out.proof?.kind, 'fail');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'user' && m.content.includes('TypeError: boom'))), 'the proof output reached the model');
});

test('a prose ending after edits with a passing proof is done AND proven', async () => {
  const dir = await repoWithProof(0);
  const out = await runAgentLoop({
    provider: scripted([write(), prose('Gotovo.')]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });
  assert.equal(out.status, 'done');
  assert.equal(out.proof?.kind, 'pass', 'the claim carries the verdict, not silence');
});

test('a plain answer to a question is untouched: no proof, no refusal', async () => {
  // The failure Fable named: a gate that fires on Q&A charges a test run for
  // every question and refuses honest "next step" advice nobody asked to run.
  const dir = await repoWithProof(1);
  const out = await runAgentLoop({
    provider: scripted([prose('Sledeće je merge u development.')]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'šta je sledeće?',
    proveBeforeDone: true,
  });
  assert.equal(out.status, 'done');
  assert.equal(out.proof, undefined);
  assert.equal(out.steps, 1);
});

test('quoted phrases are not promises', () => {
  assert.equal(unkeptPromise('Hook hvata fraze kao `javiću ti` i "čekam ishod".'), null);
  assert.equal(unkeptPromise('| obećanje | javiću ti |'), null);
  assert.equal(unkeptPromise('> javiću kad prođe'), null);
});

test('Serbian diacritics and English phrasing are both caught', () => {
  assert.equal(unkeptPromise('Čekam ishod builda.'), 'cekam ishod');
  assert.equal(unkeptPromise('Nastavljam u sledećoj poruci.'), 'sledecoj poruci');
  assert.equal(unkeptPromise("Done with step one. I'll let you know when CI passes."), "i'll let you know");
  assert.equal(unkeptPromise('Merged, tests green, preview refreshed.'), null);
});
