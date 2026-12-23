/**
 * The repository's Obsidian project notes reach the turn's context.
 *
 * Fixture vaults, unlike knowledge.test.ts: the cases that matter here -- a
 * vault with no map for this repo, no vault at all, a map past the cap -- do
 * not all exist on this machine at once. One test at the end reads the REAL
 * vault, and skips loudly when it is absent.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { runRecallTool } from './owner-tools.ts';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadVaultProject, buildContext, VAULT_MAP_CAP, type KnowledgeSet } from './knowledge.ts';
import { PANEL_WARNING, vaultNotesOff } from './daemon.ts';

const REPO = 'C:\\Work\\hyperme';

async function vault(map: string, extra: (root: string) => Promise<void> = async () => {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const dir = join(root, 'Projects', 'HyperMe');
  await mkdir(join(dir, 'Decisions'), { recursive: true });
  await mkdir(join(dir, 'Incidents'), { recursive: true });
  await writeFile(join(dir, 'HyperMe.md'), map, 'utf8');
  await extra(dir);
  return root;
}

const MAP = `---\ntip: projekat\nrepo: ${REPO}\n---\n\n# HyperMe\n\nKiosk — ključne beleške.\n`;

test('a repository its map claims gets the map and the names of its decisions and incidents', async () => {
  const root = await vault(MAP, async (dir) => {
    await writeFile(join(dir, 'Decisions', 'Dva prolaza.md'), 'body', 'utf8');
    await writeFile(join(dir, 'Incidents', '2026-09-04 Lice na telu.md'), 'body', 'utf8');
    await writeFile(join(dir, 'Decisions', 'not-a-note.txt'), 'x', 'utf8');
  });
  try {
    // Trailing separator and case differ from the map's line: still the same repo.
    const r = await loadVaultProject(root, 'c:/work/HyperMe/');
    assert.deepEqual(r.skipped, []);
    assert.ok(r.notes !== null);
    assert.equal(r.notes.name, 'HyperMe');
    assert.deepEqual(r.notes.decisions, ['Dva prolaza']);
    assert.deepEqual(r.notes.incidents, ['2026-09-04 Lice na telu']);
    assert.match(r.notes.map, /ključne beleške/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the notes land in the context as their own section, after the project rules', async () => {
  const root = await vault(MAP, async (dir) => writeFile(join(dir, 'Decisions', 'Dva prolaza.md'), 'b', 'utf8'));
  try {
    const r = await loadVaultProject(root, REPO);
    assert.ok(r.notes !== null);
    const k: KnowledgeSet = {
      rules: 'RULES',
      memories: [],
      skills: [],
      skipped: [],
      projectRules: [{ path: 'C:/Work/hyperme/CLAUDE.md', text: 'PROJECT' }],
      vaultProject: r.notes,
    };
    const system = buildContext(k, 'prolaza', 'BASE').system;
    const at = system.indexOf('# Obsidian project notes (project: HyperMe)');
    assert.ok(at > system.indexOf('PROJECT'), 'the section must be there, after the project rules');
    assert.match(system.slice(at), /## Decisions\n- Dva prolaza/);
    assert.match(system.slice(at), /## Incidents\n- \(none yet\)/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a repository no map claims is SAID, not quietly given nothing', async () => {
  const root = await vault(MAP);
  try {
    const r = await loadVaultProject(root, 'C:\\Work\\somewhere-else');
    assert.equal(r.notes, null);
    assert.equal(r.skipped.length, 1);
    assert.match(r.skipped[0]?.why ?? '', /VAULT MAP NOT LOADED: no readable project map has repo: C:\\Work\\somewhere-else$/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a vault that is not there is said as well', async () => {
  const r = await loadVaultProject(join(tmpdir(), 'senka-no-such-vault-' + process.pid), REPO);
  assert.equal(r.notes, null);
  assert.match(r.skipped[0]?.why ?? '', /VAULT MAP NOT LOADED: no Projects folder/);
});

test('the overview budgets UTF-8 bytes and includes open work below the old map cap', async () => {
  const root = await vault(MAP + '\n## Trenutno stanje\n' + 'č'.repeat(VAULT_MAP_CAP * 2) + '\n## Otvoreno\n- A pending task\n## Archive\n- Do not send this');
  try {
    const r = await loadVaultProject(root, REPO);
    assert.ok(r.notes !== null);
    const pack = buildContext({ rules: '', memories: [], skills: [], skipped: [], vaultProject: r.notes }, 'x', 'B');
    const overview = pack.ruleBlocks?.find(({ kind }) => kind === 'vault-project')?.text ?? '';
    assert.ok(Buffer.byteLength(overview) <= VAULT_MAP_CAP);
    assert.match(overview, /č…[\s\S]*## Otvoreno\n- A pending task/);
    assert.doesNotMatch(overview, /Do not send this/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a missing Decisions folder is said, not shown as "no decisions yet"', async () => {
  const root = await vault(MAP, async (dir) => rm(join(dir, 'Decisions'), { recursive: true }));
  try {
    const r = await loadVaultProject(root, REPO);
    assert.ok(r.notes !== null);
    assert.equal(r.notes.decisions, null);
    const system = buildContext({ rules: '', memories: [], skills: [], skipped: [], vaultProject: r.notes }, 'x', 'B').system;
    assert.match(system, /## Decisions\n- \(Decisions folder missing or unreadable\)/);
    assert.match(system, /## Incidents\n- \(none yet\)/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a map that exists but cannot be read is named, not reported as "no map"', async () => {
  // A folder where the map file should be: readFile fails with EISDIR, the
  // same class as Obsidian or OneDrive holding the file.
  const root = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  await mkdir(join(root, 'Projects', 'HyperMe', 'HyperMe.md'), { recursive: true });
  try {
    const r = await loadVaultProject(root, REPO);
    assert.equal(r.notes, null);
    assert.match(r.skipped[0]?.why ?? '', /no readable project map has repo: .* \(1 map\(s\) unreadable, below\)/);
    assert.match(r.skipped[1]?.why ?? '', /HyperMe\.md unreadable:/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('recall reads only the selected note and reports absent, invalid and out-of-project sources', async () => {
  const root = await vault(MAP);
  try {
    const dir = join(root, 'Projects', 'HyperMe');
    const choices = join(dir, 'Decisions');
    const note = join(choices, 'Dva prolaza.md');
    await writeFile(note, 'old content');
    await writeFile(join(choices, 'Drugi prolaz.md'), 'unrequested content');
    const { notes } = await loadVaultProject(root, REPO);
    assert.ok(notes);
    const sources = {
      memories: [], skills: [],
      vault: { name: notes.name, mapPath: notes.mapPath, decisions: notes.decisions!, incidents: [] },
    };
    const recall = (name: string) => runRecallTool(sources, { kind: 'decision', name });
    assert.deepEqual(await recall('?dva'), { ok: true, text: '1 matching title(s):\nDva prolaza' });
    const all = await recall('?');
    assert.ok(all.ok);
    assert.match(all.text, /^\d+ title\(s\):\n/);
    for (const title of notes.decisions!) assert.ok(all.text.split('\n').includes(title), title);
    await writeFile(note, 'updated čćž content');
    assert.deepEqual(await recall('DVA PROLAZA.md'), { ok: true, text: '# Dva prolaza\n\nupdated čćž content' });
    assert.deepEqual(await runRecallTool(sources, { kind: 'decision', name: 'Dva prolaza' }, () => 'reading this source is refused'),
      { ok: false, error: 'reading this source is refused' });
    assert.match(JSON.stringify(await recall('unknown')), /no entry named/);
    assert.match(JSON.stringify(await recall('..\\Secrets')), /no entry named/);
    const badKind = await runRecallTool(sources, { kind: 'source', name: 'Dva prolaza' });
    assert.ok(!badKind.ok);
    assert.match(badKind.error, /kind must be/);

    await rm(note);
    const missing = await recall('Dva prolaza');
    assert.ok(!missing.ok);
    assert.match(missing.error, /could not read.*ENOENT/);
    await mkdir(note);
    const invalid = await recall('Dva prolaza');
    assert.ok(!invalid.ok);
    assert.match(invalid.error, /not a regular file/);
    await rm(choices, { recursive: true });
    const other = join(root, 'other');
    await mkdir(other);
    await writeFile(join(other, 'Dva prolaza.md'), 'other project text');
    await symlink(other, choices, 'junction');
    const outside = await recall('Dva prolaza');
    assert.ok(!outside.ok);
    assert.match(outside.error, /outside the project/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('no vault path is never quiet: each reason has its own words, and they reach the panel', () => {
  const off = vaultNotesOff('0', undefined, false);
  assert.match(off.why, /VAULT MAP NOT LOADED: journal off \(SENKA_JOURNAL=0\)/);
  assert.match(vaultNotesOff(undefined, null, false).why, /no vault path configured/);
  assert.match(vaultNotesOff(undefined, undefined, true).why, /no vault path configured/);
  assert.match(vaultNotesOff(undefined, undefined, false).why, /no vault at .*Obsidian.*Vault/);
  assert.ok(PANEL_WARNING.test(off.why), 'the panel filter must pass vault warnings through');
});

const REAL = join(homedir(), 'Documents', 'Obsidian', 'Vault');
const realPresent = await access(join(REAL, 'Projects')).then(() => true).catch(() => false);

test('the real vault maps this repository to Senka', { skip: realPresent ? false : `no vault at ${REAL}` }, async () => {
  const r = await loadVaultProject(REAL, join(homedir(), 'senka'));
  assert.deepEqual(r.skipped, []);
  assert.equal(r.notes?.name, 'Senka');
});
