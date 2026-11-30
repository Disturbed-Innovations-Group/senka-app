/**
 * Shell profile noise (shell-noise.ts): measured from a real login shell whose
 * profile prints a line on every command, then stripped from the bash tool's
 * output -- without touching the command's own words, success or failure.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBash } from './shell.ts';
import { measureShellNoise, noiseCache, stripNoise } from './shell-noise.ts';
import { execute } from './tools.ts';

const bash = findBash();

test('a profile line printed on every command is measured, and stripped from success and failure alike', { skip: bash === null }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'senka-noise-home-'));
  await writeFile(join(home, '.bash_profile'), 'echo "profile says hi on every command" >&2\n', 'utf8');
  const work = await mkdtemp(join(tmpdir(), 'senka-noise-work-'));
  const was = process.env['HOME'];
  process.env['HOME'] = home;
  try {
    const noise = await measureShellNoise(bash as string);
    assert.ok(noise.includes('profile says hi on every command'), `measured: ${JSON.stringify(noise)}`);

    const ctx = { workDir: work, scope: [], shellNoise: noise };
    const quiet = await execute({ tool: 'bash', input: { command: 'true' } }, ctx);
    assert.deepEqual(quiet, { ok: true, content: '(no output)' }, '"(no output)" is honest again');

    const failed = await execute({ tool: 'bash', input: { command: 'echo "the real error" >&2; exit 3' } }, ctx);
    assert.equal(failed.ok, false);
    const err = 'error' in failed ? failed.error : '';
    assert.match(err, /^exit 3\nthe real error$/, 'the real error kept, first');
    assert.doesNotMatch(err, /profile says hi/);

    // The control: without the measurement the line is there.
    const raw = await execute({ tool: 'bash', input: { command: 'true' } }, { workDir: work, scope: [] });
    assert.match(raw.ok ? raw.content : '', /profile says hi/);
  } finally {
    if (was === undefined) delete process.env['HOME'];
    else process.env['HOME'] = was;
  }
});

test('only whole lines go; a noise string inside a longer line stays', () => {
  assert.equal(stripNoise('hi\nreal hi output', ['hi']), 'real hi output');
  assert.equal(stripNoise('untouched\n', []), 'untouched\n');
});

test('only the LEADING block goes, each line once: the same words later are the command\'s own', () => {
  // The profile runs before the command, so it prints first. A later "hi" is output.
  assert.equal(stripNoise('hi\nreal output\nhi', ['hi']), 'real output\nhi');
  assert.equal(stripNoise('hi\nhi\nreal', ['hi']), 'hi\nreal', 'one noise line removes one occurrence');
  // Indentation of the first real line is the command's, and stays.
  assert.equal(stripNoise('hi\n  indented: yes', ['hi']), '  indented: yes');
});

test('the cache waits for the first measurement only, and refreshes a stale one in the background', async () => {
  let runs = 0;
  let clock = 0;
  const cache = noiseCache(async () => [`run ${++runs}`], 1_000, () => clock);
  assert.deepEqual(await cache.current(), ['run 1']);
  assert.deepEqual(await cache.current(), ['run 1'], 'fresh: not measured again');
  clock = 5_000;
  assert.deepEqual(await cache.current(), ['run 1'], 'stale: answered at once');
  await cache.refresh();
  assert.deepEqual(await cache.current(), ['run 2'], 'and replaced once the refresh lands');
});
