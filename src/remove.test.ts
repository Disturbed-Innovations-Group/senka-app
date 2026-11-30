/**
 * `remove` deletes without asking only when git proves nothing unrecoverable
 * is there -- and every refusal must leave the disk exactly as it was.
 *
 * Each case runs against a real repository on disk: the whole point of the
 * tool is that it asks git and the file system, not a parser, so a mocked git
 * would test nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeSafely } from './remove.ts';
import { decide } from './policy.ts';

async function repo(): Promise<{ dir: string; daemon: string; done: () => Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), 'senka-remove-'));
  const dir = join(base, 'work');
  const daemon = join(base, 'daemon');
  await mkdir(dir);
  await mkdir(daemon);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'core.autocrlf', 'false');
  await writeFile(join(dir, '.gitignore'), 'state/\nbuild/\ndist/\nnotes/\nvend/\n*.log\n', 'utf8');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'a.ts'), 'a', 'utf8');
  await writeFile(join(dir, 'src', 'b.ts'), 'b', 'utf8');
  g('add', '.gitignore', 'src/a.ts', 'src/b.ts');
  g('commit', '-q', '-m', 'init');
  return { dir, daemon, done: () => rm(base, { recursive: true, force: true }) };
}

const exists = (p: string) => stat(p).then(() => true, () => false);

test('an ignored folder (test state) is removed without asking', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'state', 'sessions', 'x'), { recursive: true });
    await writeFile(join(r.dir, 'state', 'sessions', 'x', 's.json'), '{}', 'utf8');
    await writeFile(join(r.dir, 'state', 'bg.json'), '{}', 'utf8');
    const out = await removeSafely(r.dir, 'state', r.daemon);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(await exists(join(r.dir, 'state')), false, 'read back from disk: gone');
    assert.equal(await exists(join(r.dir, 'src', 'a.ts')), true, 'what remains is still there');
  } finally {
    await r.done();
  }
});

test('a committed, unchanged folder is removed -- git holds it', async () => {
  const r = await repo();
  try {
    const out = await removeSafely(r.dir, 'src', r.daemon);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(await exists(join(r.dir, 'src')), false);
  } finally {
    await r.done();
  }
});

test('an untracked, not ignored file is uncommitted work: refused, nothing deleted', async () => {
  const r = await repo();
  try {
    await writeFile(join(r.dir, 'src', 'new.ts'), 'mine', 'utf8');
    const out = await removeSafely(r.dir, 'src', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /new\.ts/);
    assert.equal(await exists(join(r.dir, 'src', 'a.ts')), true, 'a refusal deletes nothing');
    assert.equal(await exists(join(r.dir, 'src', 'new.ts')), true);
  } finally {
    await r.done();
  }
});

test('a modified tracked file is uncommitted work: refused', async () => {
  const r = await repo();
  try {
    await writeFile(join(r.dir, 'src', 'a.ts'), 'changed', 'utf8');
    const out = await removeSafely(r.dir, 'src/a.ts', r.daemon);
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.dir, 'src', 'a.ts')), true);
  } finally {
    await r.done();
  }
});

test('an ignored secret store is not disposable: refused', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'build'), { recursive: true });
    await writeFile(join(r.dir, 'build', '.env.local'), 'X=1', 'utf8');
    const out = await removeSafely(r.dir, 'build', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /secret/);
    assert.equal(await exists(join(r.dir, 'build', '.env.local')), true);
  } finally {
    await r.done();
  }
});

test('outside the work folder, the work folder itself, and .git are refused', async () => {
  const r = await repo();
  try {
    for (const p of ['..', '../daemon', '.', '.git', '.git/hooks']) {
      const out = await removeSafely(r.dir, p, r.daemon);
      assert.equal(out.ok, false, p);
    }
    assert.equal(await exists(join(r.dir, '.git')), true);
    assert.equal(await exists(r.daemon), true);
  } finally {
    await r.done();
  }
});

test('the folder Senka itself runs from is never removed, ignored or not', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'state'), { recursive: true });
    await writeFile(join(r.dir, 'state', 'live.json'), '{}', 'utf8');
    // The work folder IS the daemon's folder: its ignored state is live state.
    const out = await removeSafely(r.dir, 'state', r.dir);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /Senka itself runs from/);
    assert.equal(await exists(join(r.dir, 'state', 'live.json')), true);
  } finally {
    await r.done();
  }
});

test('a junction inside the target is refused, and its target survives', async () => {
  const r = await repo();
  try {
    await writeFile(join(r.daemon, 'precious.txt'), 'keep', 'utf8');
    await mkdir(join(r.dir, 'state'), { recursive: true });
    await symlink(r.daemon, join(r.dir, 'state', 'link'), 'junction');
    const out = await removeSafely(r.dir, 'state', join(r.dir, '..', 'elsewhere'));
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /link or junction/);
    assert.equal(await exists(join(r.daemon, 'precious.txt')), true);
  } finally {
    await r.done();
  }
});

test('a target that is itself a junction pointing out is refused', async () => {
  const r = await repo();
  try {
    await writeFile(join(r.daemon, 'precious.txt'), 'keep', 'utf8');
    await symlink(r.daemon, join(r.dir, 'build'), 'junction');
    const out = await removeSafely(r.dir, 'build', join(r.dir, '..', 'elsewhere'));
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.daemon, 'precious.txt')), true);
  } finally {
    await r.done();
  }
});

test('a nested repository is refused', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'build', 'inner'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(r.dir, 'build', 'inner'), windowsHide: true });
    const out = await removeSafely(r.dir, 'build', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /nested repository/);
  } finally {
    await r.done();
  }
});

test('outside a git repository nothing is removed', async () => {
  const base = await mkdtemp(join(tmpdir(), 'senka-remove-nogit-'));
  try {
    await mkdir(join(base, 'junk'));
    await writeFile(join(base, 'junk', 'f'), 'x', 'utf8');
    const out = await removeSafely(base, 'junk', join(base, '..', 'nowhere-daemon'));
    assert.equal(out.ok, false);
    assert.equal(await exists(join(base, 'junk', 'f')), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- holes measured by the first silent-failure-hunter review (2026-10-13) ---

test('a target INSIDE a nested repository (worktree, vendored clone) is refused', async () => {
  const r = await repo();
  try {
    const inner = join(r.dir, 'vend', 'nr');
    await mkdir(join(inner, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: inner, windowsHide: true });
    await writeFile(join(inner, 'src', 'w.txt'), 'their uncommitted work', 'utf8');
    const out = await removeSafely(r.dir, 'vend/nr/src', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /nested repository/);
    assert.equal(await exists(join(inner, 'src', 'w.txt')), true);
  } finally {
    await r.done();
  }
});

test('a .gitignore rewritten to ignore everything does not make work disposable', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'fresh'), { recursive: true });
    await writeFile(join(r.dir, 'fresh', 'idea.ts'), 'new work', 'utf8');
    await writeFile(join(r.dir, '.gitignore'), '*\n', 'utf8');
    const out = await removeSafely(r.dir, 'fresh', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /ignore file/);
    assert.equal(await exists(join(r.dir, 'fresh', 'idea.ts')), true);
  } finally {
    await r.done();
  }
});

test('a new self-ignoring .gitignore inside the target does not make work disposable', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'fresh'), { recursive: true });
    await writeFile(join(r.dir, 'fresh', 'idea.ts'), 'new work', 'utf8');
    await writeFile(join(r.dir, 'fresh', '.gitignore'), '*\n', 'utf8');
    const out = await removeSafely(r.dir, 'fresh', r.daemon);
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.dir, 'fresh', 'idea.ts')), true);
  } finally {
    await r.done();
  }
});

test('a rule in info/exclude does not make work disposable', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'fresh'), { recursive: true });
    await writeFile(join(r.dir, 'fresh', 'idea.ts'), 'new work', 'utf8');
    await writeFile(join(r.dir, '.git', 'info', 'exclude'), 'fresh/\n', 'utf8');
    const out = await removeSafely(r.dir, 'fresh', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /idea\.ts/);
    assert.equal(await exists(join(r.dir, 'fresh', 'idea.ts')), true);
  } finally {
    await r.done();
  }
});

test('ignored but not a build/cache/test folder is not disposable', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'notes'), { recursive: true });
    await writeFile(join(r.dir, 'notes', 'plan.md'), 'mine', 'utf8');
    const out = await removeSafely(r.dir, 'notes', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /not a build, cache or test file/);
    assert.equal(await exists(join(r.dir, 'notes', 'plan.md')), true);
  } finally {
    await r.done();
  }
});

test('a database inside ignored test state is not disposable', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'state'), { recursive: true });
    await writeFile(join(r.dir, 'state', 'local.sqlite'), 'rows', 'utf8');
    const out = await removeSafely(r.dir, 'state', r.daemon);
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.dir, 'state', 'local.sqlite')), true);
  } finally {
    await r.done();
  }
});

test('an edit hidden by skip-worktree or assume-unchanged is refused', async () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    const r = await repo();
    try {
      execFileSync('git', ['update-index', flag, 'src/a.ts'], { cwd: r.dir, windowsHide: true });
      await writeFile(join(r.dir, 'src', 'a.ts'), 'edited, and git told not to look', 'utf8');
      const out = await removeSafely(r.dir, 'src', r.daemon);
      assert.equal(out.ok, false, flag);
      assert.match(!out.ok ? out.error : '', /look away/, flag);
      assert.equal(await exists(join(r.dir, 'src', 'a.ts')), true, flag);
    } finally {
      await r.done();
    }
  }
});

test('a junction in a PARENT folder is refused, and what it points at survives', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.daemon, 'sub'), { recursive: true });
    await writeFile(join(r.daemon, 'sub', 'precious.txt'), 'keep', 'utf8');
    await mkdir(join(r.dir, 'build'), { recursive: true });
    await symlink(r.daemon, join(r.dir, 'build', 'j'), 'junction');
    const out = await removeSafely(r.dir, 'build/j/sub', join(r.dir, '..', 'elsewhere'));
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.daemon, 'sub', 'precious.txt')), true);
  } finally {
    await r.done();
  }
});

test('.GIT in another case is still a nested repository', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'build', 'x', '.GIT'), { recursive: true });
    const out = await removeSafely(r.dir, 'build', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /nested repository/);
  } finally {
    await r.done();
  }
});

test('a GIT_DIR left in the environment does not steer the check to another repository', async () => {
  const r = await repo();
  const other = await repo();
  const saved = process.env['GIT_DIR'];
  try {
    await writeFile(join(r.dir, 'src', 'new.ts'), 'mine', 'utf8');
    // The OTHER repository is clean; if git answered for it, this would pass.
    process.env['GIT_DIR'] = join(other.dir, '.git');
    const out = await removeSafely(r.dir, 'src', r.daemon);
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.dir, 'src', 'new.ts')), true);
  } finally {
    if (saved === undefined) delete process.env['GIT_DIR'];
    else process.env['GIT_DIR'] = saved;
    await r.done();
    await other.done();
  }
});

test('node_modules and build output are still removed without asking', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'build', 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(r.dir, 'build', 'node_modules', 'pkg', 'index.js'), 'x', 'utf8');
    await writeFile(join(r.dir, 'build', 'node_modules', 'pkg', '.gitignore'), 'tmp\n', 'utf8');
    await writeFile(join(r.dir, 'build', 'out.js'), 'x', 'utf8');
    await writeFile(join(r.dir, 'debug.log'), 'x', 'utf8');
    const a = await removeSafely(r.dir, 'build', r.daemon);
    assert.equal(a.ok, true, JSON.stringify(a));
    const b = await removeSafely(r.dir, 'debug.log', r.daemon);
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(await exists(join(r.dir, 'build')), false);
    assert.equal(await exists(join(r.dir, 'src', 'a.ts')), true);
  } finally {
    await r.done();
  }
});

// --- second review (2026-10-13) ---

test('a clean filter that makes an edited file look unchanged is refused', async () => {
  const r = await repo();
  try {
    await writeFile(join(r.dir, '.git', 'info', 'attributes'), 'src/a.ts filter=hide\n', 'utf8');
    execFileSync('git', ['config', 'filter.hide.clean', 'cat'], { cwd: r.dir, windowsHide: true });
    const out = await removeSafely(r.dir, 'src', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /filter/);
    assert.equal(await exists(join(r.dir, 'src', 'a.ts')), true);
  } finally {
    await r.done();
  }
});

test('source a person wrote under an unanchored state/ rule is not disposable', async () => {
  const r = await repo();
  try {
    // `state/` in .gitignore also ignores src/state/ -- by accident.
    await mkdir(join(r.dir, 'src', 'state'), { recursive: true });
    await writeFile(join(r.dir, 'src', 'state', 'sessionStore.ts'), 'export const s = 1;', 'utf8');
    const out = await removeSafely(r.dir, 'src/state', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /sessionStore\.ts/);
    assert.equal(await exists(join(r.dir, 'src', 'state', 'sessionStore.ts')), true);
  } finally {
    await r.done();
  }
});

test('signing material inside build output is not disposable', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'build'), { recursive: true });
    await writeFile(join(r.dir, 'build', 'AuthKey.p8'), 'key', 'utf8');
    const out = await removeSafely(r.dir, 'build', r.daemon);
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.dir, 'build', 'AuthKey.p8')), true);
  } finally {
    await r.done();
  }
});

// --- supervisor review (2026-10-13) ---

test('dist/ with emitted .d.ts and a copied README is still removed', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'dist', 'types'), { recursive: true });
    await writeFile(join(r.dir, 'dist', 'index.js'), 'x', 'utf8');
    await writeFile(join(r.dir, 'dist', 'types', 'index.d.ts'), 'export {};', 'utf8');
    await writeFile(join(r.dir, 'dist', 'README.md'), '# copied', 'utf8');
    const out = await removeSafely(r.dir, 'dist', r.daemon);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(await exists(join(r.dir, 'dist')), false);
  } finally {
    await r.done();
  }
});

test('an untracked, NOT ignored file in out/ is work, not output: refused', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'out'), { recursive: true });
    await writeFile(join(r.dir, 'out', 'final-render.bin'), 'render', 'utf8');
    const out = await removeSafely(r.dir, 'out', r.daemon);
    assert.equal(out.ok, false);
    assert.equal(await exists(join(r.dir, 'out', 'final-render.bin')), true);
  } finally {
    await r.done();
  }
});

test('an untracked .gitignore hiding a file in out/ is refused', async () => {
  const r = await repo();
  try {
    await mkdir(join(r.dir, 'out'), { recursive: true });
    await writeFile(join(r.dir, 'out', '.gitignore'), '*\n', 'utf8');
    await writeFile(join(r.dir, 'out', 'final-render.bin'), 'render', 'utf8');
    const out = await removeSafely(r.dir, 'out', r.daemon);
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /ignore file/);
    assert.equal(await exists(join(r.dir, 'out', 'final-render.bin')), true);
  } finally {
    await r.done();
  }
});

test('policy: remove reaches any folder but a secret store, refused in plan mode, never asks', () => {
  const ctx = { workDir: process.cwd(), scope: [] };
  assert.equal(decide({ tool: 'remove', input: { path: 'state' } }, ctx).kind, 'allow');
  // Other folders are open since 2026-11-23 (owner); remove.ts still keeps uncommitted work.
  assert.equal(decide({ tool: 'remove', input: { path: join(process.cwd(), '..', 'elsewhere') } }, ctx).kind, 'allow');
  assert.equal(decide({ tool: 'remove', input: { path: '.env.local' } }, ctx).kind, 'deny');
  assert.equal(decide({ tool: 'remove', input: { path: 'state' } }, { ...ctx, planOnly: true }).kind, 'deny');
});

test('policy: a shell recursive delete runs without a question (2026-11-23)', () => {
  const ctx = { workDir: process.cwd(), scope: [] };
  assert.equal(decide({ tool: 'bash', input: { command: 'rm -rf state/sessions' } }, ctx).kind, 'allow');
});
