/**
 * scripts/seed-knowledge.mjs -- the Mac installer's notes step -- against a
 * temporary home folder. Runs on every system (it is plain node), so the
 * contract it shares with seed-knowledge.ps1 is proven here and on the Linux
 * worker, not only on a Mac.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const script = join(import.meta.dirname, '..', 'scripts', 'seed-knowledge.mjs');
const kit = join(import.meta.dirname, '..', 'kit');
const homes: string[] = [];
after(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

function run(home: string, kitDir = kit) {
  const r = spawnSync(process.execPath, [script, '--home', home, '--kit', kitDir], { encoding: 'utf8' });
  return { code: r.status, lines: r.stdout.split('\n').filter((l) => l !== '') };
}

test('a fresh home gets the whole kit, and every line says what happened', () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-seed-'));
  homes.push(home);
  const r = run(home);
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(r.lines.length > 0);
  assert.ok(r.lines.every((l) => l.startsWith('created ')), r.lines.join('\n'));
  assert.ok(existsSync(join(home, '.claude', 'CLAUDE.md')));
  assert.ok(existsSync(join(home, '.claude', 'TODO.md')));
  for (const d of ['Daily', 'Inbox', 'Projects', 'Archive']) assert.ok(existsSync(join(home, 'Documents', 'Obsidian', 'Vault', d)), d);
  // Bytes, not text: the kit file arrives identical.
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), readFileSync(join(kit, 'claude', 'CLAUDE.md'), 'utf8'));
});

test("a person's own file is kept, never overwritten", () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-seed-'));
  homes.push(home);
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'MINE');
  const r = run(home);
  assert.equal(r.code, 0);
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), 'MINE');
  assert.ok(r.lines.some((l) => l === `kept ${join(home, '.claude', 'CLAUDE.md')}`));

  // A second run creates nothing.
  const again = run(home);
  assert.equal(again.code, 0);
  assert.ok(again.lines.every((l) => l.startsWith('kept ')), again.lines.join('\n'));
});

test('a missing kit is a failed line and exit 1, not silence', () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-seed-'));
  homes.push(home);
  const r = run(home, join(home, 'no-kit'));
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => l.startsWith('failed ') && l.includes('kit folder missing')));
  assert.equal(readdirSync(home).includes('.claude'), false);
});
