/**
 * Testovi za branch-watch.ts — bez pravog gita, samo ponašanje poredjenja.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BranchWatcher } from './branch-watch.ts';

const repo = 'C:\\repo';

const sess = (
  id: string,
  branch: string | null = 'fix/x',
  target: string | null = 'development',
  production: string | null = 'main',
) => ({ id, repoDir: repo, branch, target, production });

test('prepare: skuplja zanimljive ref-ove po repou', () => {
  const w = new BranchWatcher();
  const byRepo = w.prepare([sess('s1'), sess('s2', 'feat/y')]);
  const refs = [...(byRepo.get(repo) ?? [])].sort();
  assert.deepEqual(refs, [
    'refs/heads/development',
    'refs/heads/feat/y',
    'refs/heads/fix/x',
    'refs/heads/main',
    'refs/remotes/origin/main',
  ]);
});

test('changed: prvi put beleži bez da prijavljuje promenu', () => {
  const w = new BranchWatcher();
  const readings = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa'],
    ['refs/heads/development', 'bbb'],
    ['refs/heads/main', 'ccc'],
    ['refs/remotes/origin/main', 'ddd'],
  ])]]);
  // Inicijalizacija: ništa nije praćeno pre ovoga, nema promena.
  const changed = w.changed([sess('s1')], readings);
  assert.equal(changed.size, 0);
});

test('changed: detektuje promenu bilo kog ref-a', () => {
  const w = new BranchWatcher();
  const r1 = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa'],
    ['refs/heads/development', 'bbb'],
    ['refs/heads/main', 'ccc'],
    ['refs/remotes/origin/main', 'ddd'],
  ])]]);
  w.changed([sess('s1')], r1);

  const r2 = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa'],
    ['refs/heads/development', 'bbb-changed'],
    ['refs/heads/main', 'ccc'],
    ['refs/remotes/origin/main', 'ddd'],
  ])]]);
  const changed = w.changed([sess('s1')], r2);
  assert.deepEqual([...changed], ['s1']);
});

test('changed: ne prijavljuje ako se ništa nije pomerilo', () => {
  const w = new BranchWatcher();
  const r1 = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa'],
    ['refs/heads/development', 'bbb'],
    ['refs/heads/main', 'ccc'],
    ['refs/remotes/origin/main', 'ddd'],
  ])]]);
  w.changed([sess('s1')], r1);
  const changed = w.changed([sess('s1')], r1);
  assert.equal(changed.size, 0);
});

test('changed: samo sesija čiji ref je pomerio', () => {
  const w = new BranchWatcher();
  const r1 = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa'],
    ['refs/heads/feat/y', '111'],
    ['refs/heads/development', 'bbb'],
    ['refs/heads/main', 'ccc'],
    ['refs/remotes/origin/main', 'ddd'],
  ])]]);
  w.changed([sess('s1'), sess('s2', 'feat/y')], r1);

  const r2 = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa-changed'],
    ['refs/heads/feat/y', '111'],
    ['refs/heads/development', 'bbb'],
    ['refs/heads/main', 'ccc'],
    ['refs/remotes/origin/main', 'ddd'],
  ])]]);
  const changed = w.changed([sess('s1'), sess('s2', 'feat/y')], r2);
  assert.deepEqual([...changed].sort(), ['s1']);
});

test('changed: detektuje ponovno pojavljivanje branch-a (null -> hash)', () => {
  const w = new BranchWatcher();
  const r1 = new Map([[repo, new Map([
    ['refs/heads/fix/x', null],
  ])]]);
  w.changed([sess('s1')], r1);

  const r2 = new Map([[repo, new Map([
    ['refs/heads/fix/x', 'aaa'],
  ])]]);
  const changed = w.changed([sess('s1')], r2);
  assert.deepEqual([...changed], ['s1']);
});

test('changed: branch === target se ne duplira', () => {
  const w = new BranchWatcher();
  const r1 = new Map([[repo, new Map([
    ['refs/heads/development', 'aaa'],
    ['refs/heads/main', 'bbb'],
    ['refs/remotes/origin/main', 'ccc'],
  ])]]);
  w.changed([sess('s1', 'development')], r1);
  const r2 = new Map([[repo, new Map([
    ['refs/heads/development', 'aaa'],
    ['refs/heads/main', 'bbb'],
    ['refs/remotes/origin/main', 'ccc'],
  ])]]);
  const changed = w.changed([sess('s1', 'development')], r2);
  assert.equal(changed.size, 0);
});

test('track: completed sesija ispada iz praćenja, ponovo aktivirana se vraća', () => {
  const w = new BranchWatcher();
  // Prvi krug: sve aktivne sesije ulaze i mere se odmah.
  assert.deepEqual(w.track(['s1', 's2']).sort(), ['s1', 's2']);
  // Ništa novo: niko ne ulazi.
  assert.deepEqual(w.track(['s1', 's2']), []);
  // s2 čekirana kao completed: više se ne prati.
  assert.deepEqual(w.track(['s1']), []);
  // s2 ponovo aktivirana: ulazi nazad i meri se odmah.
  assert.deepEqual(w.track(['s1', 's2']), ['s2']);
});

test('readRefs: jedan git poziv, ref koji ne postoji je null', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'bw-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'development');
  writeFileSync(join(dir, 'a.txt'), 'a');
  g('add', 'a.txt');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'a');
  const head = g('rev-parse', 'HEAD');
  const w = new BranchWatcher();
  const read = await w.readRefs(dir, ['refs/heads/development', 'refs/heads/nema']);
  assert.deepEqual(read, new Map([['refs/heads/development', head], ['refs/heads/nema', null]]));
});
