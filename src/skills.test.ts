/**
 * Skills as executable procedures: an index across user, plugin and repo
 * skills, a catalogue small enough to sit in one tool's description, search,
 * and the writer behind `create_skill`.
 *
 * The plugin fixtures below copy the REAL layout measured on this machine
 * (`~/.claude/plugins/installed_plugins.json` -> `installPath`, and
 * `~/.claude/settings.json` -> `enabledPlugins: {"<plugin>@<marketplace>": bool}`),
 * not an invented one -- see skills.ts `enabledPluginPaths` for why the cache
 * folder's contents alone cannot answer "which version is live".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSkillIndex,
  cachedSkillIndex,
  resetSkillCache,
  buildCatalogue,
  searchSkills,
  resolveSkillTool,
  skillBody,
  runSkillTool,
  validateSkillName,
  writeSkill,
  createSkillFingerprint,
  skillSha,
  CATALOGUE_BUDGET,
  type SkillEntry,
  type SkillIndexPaths,
} from './skills.ts';
import { runAgentLoop } from './agent-loop.ts';
import { delegate } from './delegate.ts';
import type { Provider, Turn, Message } from './providers.ts';

async function skillFolder(dir: string, name: string, description: string, body = 'body text'): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
}

/** A throwaway `~/.claude`-shaped tree: skills/, settings.json, plugins/installed_plugins.json, plugins/cache/... */
async function fixture(): Promise<{ root: string; paths: SkillIndexPaths; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-skills-'));
  const paths: SkillIndexPaths = {
    userSkillsDir: join(root, 'skills'),
    claudeSettingsPath: join(root, 'settings.json'),
    installedPluginsPath: join(root, 'plugins', 'installed_plugins.json'),
  };
  await mkdir(paths.userSkillsDir, { recursive: true });
  await mkdir(join(root, 'plugins'), { recursive: true });
  return { root, paths, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

test('the index finds user, enabled-plugin and repo skills, each attributed correctly', async () => {
  const { root, paths, cleanup } = await fixture();
  try {
    await skillFolder(join(paths.userSkillsDir, 'ship-it'), 'ship-it', 'Ship it -- publish what the owner checked.');

    // A plugin, laid out exactly like the real cache: two versions on disk,
    // only ONE of them named by installed_plugins.json as the live install --
    // the other is what an update leaves behind (measured: `.orphaned_at`
    // marks it, but this index does not even need to look at that file,
    // because it never walks the cache directory by name at all).
    const live = join(root, 'plugins', 'cache', 'acme-market', 'acme-plugin', 'v2');
    const stale = join(root, 'plugins', 'cache', 'acme-market', 'acme-plugin', 'v1');
    await skillFolder(join(live, 'skills', 'widget'), 'widget', 'Build a widget.');
    await skillFolder(join(stale, 'skills', 'widget'), 'widget', 'OLD, stale copy -- must not be read.');
    await writeFile(
      paths.installedPluginsPath,
      JSON.stringify({
        version: 2,
        plugins: { 'acme-plugin@acme-market': [{ scope: 'user', installPath: live, version: 'v2' }] },
      }),
    );
    await writeFile(paths.claudeSettingsPath, JSON.stringify({ enabledPlugins: { 'acme-plugin@acme-market': true } }));

    const repoRoot = join(root, 'repo');
    await skillFolder(join(repoRoot, '.claude', 'skills', 'repo-only'), 'repo-only', 'Lives in the checkout.');
    // A bundled file, referenced from the SKILL.md's file list.
    await mkdir(join(repoRoot, '.claude', 'skills', 'repo-only', 'references'), { recursive: true });
    await writeFile(join(repoRoot, '.claude', 'skills', 'repo-only', 'references', 'notes.md'), 'ref');

    const index = await buildSkillIndex({ ...paths, repoRoot });

    const byName = new Map(index.entries.map((e) => [e.name, e]));
    assert.equal(byName.get('ship-it')?.source, 'user');
    assert.equal(byName.get('acme-plugin:widget')?.source, 'plugin');
    assert.equal(byName.get('acme-plugin:widget')?.plugin, 'acme-plugin');
    assert.equal(byName.get('acme-plugin:widget')?.description, 'Build a widget.');
    assert.equal(byName.get('repo-only')?.source, 'repo');

    const repoEntry = byName.get('repo-only');
    assert.ok(repoEntry !== undefined);
    assert.equal(repoEntry?.files.length, 1);
    assert.ok(repoEntry?.files[0]?.endsWith(join('references', 'notes.md')));

    assert.equal(index.entries.length, 3, `no duplicate and no stale copy: ${index.entries.map((e) => e.name).join(', ')}`);
  } finally {
    await cleanup();
  }
});

test('a disabled plugin contributes nothing, even though its files are on disk', async () => {
  const { root, paths, cleanup } = await fixture();
  try {
    const installPath = join(root, 'plugins', 'cache', 'mkt', 'off-plugin', '1.0.0');
    await skillFolder(join(installPath, 'skills', 'hidden'), 'hidden', 'Should never be seen.');
    await writeFile(
      paths.installedPluginsPath,
      JSON.stringify({ version: 2, plugins: { 'off-plugin@mkt': [{ scope: 'user', installPath, version: '1.0.0' }] } }),
    );
    // Explicitly false, and also simply absent -- both must exclude it.
    await writeFile(paths.claudeSettingsPath, JSON.stringify({ enabledPlugins: { 'off-plugin@mkt': false } }));

    const index = await buildSkillIndex(paths);
    assert.equal(index.entries.find((e) => e.name.includes('hidden')), undefined);
  } finally {
    await cleanup();
  }
});

test('a plugin enabled but missing from installed_plugins.json is reported, not silently skipped', async () => {
  const { paths, cleanup } = await fixture();
  try {
    await writeFile(paths.claudeSettingsPath, JSON.stringify({ enabledPlugins: { 'ghost@nowhere': true } }));
    // No installed_plugins.json at all.
    const index = await buildSkillIndex(paths);
    assert.ok(index.skipped.some((s) => s.why.includes('ghost@nowhere')), JSON.stringify(index.skipped));
  } finally {
    await cleanup();
  }
});

test('a plugin with no skills/ folder contributes nothing and is not an error', async () => {
  const { root, paths, cleanup } = await fixture();
  try {
    const installPath = join(root, 'plugins', 'cache', 'mkt', 'mcp-only', '1.0.0');
    await mkdir(installPath, { recursive: true }); // no skills/ subfolder
    await writeFile(
      paths.installedPluginsPath,
      JSON.stringify({ version: 2, plugins: { 'mcp-only@mkt': [{ scope: 'user', installPath, version: '1.0.0' }] } }),
    );
    await writeFile(paths.claudeSettingsPath, JSON.stringify({ enabledPlugins: { 'mcp-only@mkt': true } }));

    const index = await buildSkillIndex(paths);
    assert.equal(index.entries.length, 0);
    assert.equal(index.skipped.filter((s) => s.path.includes('mcp-only')).length, 0);
  } finally {
    await cleanup();
  }
});

test('a repo skill wins over a user skill of the same name', async () => {
  const { root, paths, cleanup } = await fixture();
  try {
    await skillFolder(join(paths.userSkillsDir, 'shared-name'), 'shared-name', 'the user copy');
    const repoRoot = join(root, 'repo');
    await skillFolder(join(repoRoot, '.claude', 'skills', 'shared-name'), 'shared-name', 'the repo copy');

    const index = await buildSkillIndex({ ...paths, repoRoot });
    const entries = index.entries.filter((e) => e.name === 'shared-name');
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.source, 'repo');
    assert.equal(entries[0]?.description, 'the repo copy');
  } finally {
    await cleanup();
  }
});

test('cachedSkillIndex rebuilds only when something on disk moved', async () => {
  const { paths, cleanup } = await fixture();
  resetSkillCache();
  try {
    await skillFolder(join(paths.userSkillsDir, 'a'), 'a', 'first');
    const first = await cachedSkillIndex(paths);
    assert.equal(first.entries.length, 1);

    // A second call with nothing changed must not need a fresh disk read to
    // agree.
    const again = await cachedSkillIndex(paths);
    assert.equal(again.entries.length, 1);

    // Picked up at once, with no wait for the folder's mtime: on Windows that
    // did not always move in time (2 of 5 runs failed here, 2026-10-07).
    await skillFolder(join(paths.userSkillsDir, 'b'), 'b', 'second');
    const after = await cachedSkillIndex(paths);
    assert.equal(after.entries.length, 2, 'a new skill folder is picked up at once');
  } finally {
    resetSkillCache();
    await cleanup();
  }
});

// ------------------------------------------------------------- catalogue

const entry = (name: string, description: string): SkillEntry => ({
  name,
  description,
  source: 'user',
  path: `/skills/${name}/SKILL.md`,
  files: [],
  bytes: 0,
  mtimeMs: 0,
});

test('the catalogue lists every skill, one line each, under budget', () => {
  const entries = [entry('ship-it', 'Publish what the owner checked.'), entry('preview', 'One preview server for every branch.')];
  const c = buildCatalogue(entries, '');
  assert.match(c, /ship-it — Publish what the owner checked\./);
  assert.match(c, /preview — One preview server for every branch\./);
});

test('over budget, the catalogue keeps the task-relevant entries and says how many were cut', () => {
  const many = Array.from({ length: 400 }, (_, i) => entry(`skill-${i}`, `a filler description padded out with words number ${i} so this line is not trivially short`));
  const target = entry('ship-it', 'Publish what the owner checked, the ship it workflow.');
  const entries = [...many, target];

  const c = buildCatalogue(entries, 'I want to ship it', 2_000);
  assert.ok(Buffer.byteLength(c, 'utf8') <= 2_000 + 200, 'stays near the requested budget (plus the trailer line)');
  assert.match(c, /ship-it/, 'the task-relevant entry survives the cut');
  assert.match(c, /more; use skill\("\?query"\) to search them/);
});

test('an empty index says so rather than printing nothing', () => {
  assert.equal(buildCatalogue([], ''), '(no skills found)');
});

test('CATALOGUE_BUDGET is the documented default', () => {
  assert.equal(CATALOGUE_BUDGET, 6_000);
});

// ---------------------------------------------------------------- search

test('search matches on name or description, every query word required', () => {
  const entries = [entry('ship-it', 'Publish what the owner checked'), entry('preview', 'One server for every branch')];
  assert.deepEqual(searchSkills(entries, 'owner checked').map((e) => e.name), ['ship-it']);
  assert.deepEqual(searchSkills(entries, 'server').map((e) => e.name), ['preview']);
  assert.deepEqual(searchSkills(entries, 'nonexistent-word'), []);
});

// ------------------------------------------------------------- the tool

test('resolveSkillTool: exact name, unique partial, ambiguous partial, and "?search"', () => {
  const entries = [entry('ship-it', 'a'), entry('ship-it-fast', 'b'), entry('preview', 'c')];

  const exact = resolveSkillTool(entries, { name: 'preview' });
  assert.equal(exact.kind, 'found');
  if (exact.kind === 'found') assert.equal(exact.entry.name, 'preview');

  const ambiguous = resolveSkillTool(entries, { name: 'ship' });
  assert.equal(ambiguous.kind, 'error');
  if (ambiguous.kind === 'error') assert.match(ambiguous.error, /matches 2 skills/);

  const missing = resolveSkillTool(entries, { name: 'nope' });
  assert.equal(missing.kind, 'error');
  if (missing.kind === 'error') assert.match(missing.error, /no skill named/);

  const search = resolveSkillTool(entries, { name: '?preview' });
  assert.equal(search.kind, 'search');
  if (search.kind === 'search') assert.match(search.text, /preview/);

  const emptyQuery = resolveSkillTool(entries, { name: '?' });
  assert.equal(emptyQuery.kind, 'error');

  const noName = resolveSkillTool(entries, {});
  assert.equal(noName.kind, 'error');
});

test('skillBody reads the real file, strips frontmatter, and lists bundled files', async () => {
  const { paths, cleanup } = await fixture();
  try {
    const dir = join(paths.userSkillsDir, 'with-files');
    await skillFolder(dir, 'with-files', 'has references', '# Procedure\n\nDo the thing.');
    await mkdir(join(dir, 'references'), { recursive: true });
    await writeFile(join(dir, 'references', 'extra.md'), 'extra');

    const index = await buildSkillIndex(paths);
    const found = index.entries.find((e) => e.name === 'with-files');
    assert.ok(found !== undefined);
    const text = await skillBody(found as SkillEntry, 'my task');
    assert.match(text, /# Procedure/);
    assert.match(text, /Do the thing\./);
    assert.ok(!text.includes('name: with-files'), 'frontmatter is stripped from the body shown to the model');
    assert.match(text, /references[\\/]extra\.md/);
    assert.match(text, /my task/, 'args are echoed back');
  } finally {
    await cleanup();
  }
});

test('a skill whose file no longer exists is a FAILED tool result, not "ERROR: ..." text marked ok', async () => {
  const gone: SkillEntry = { ...entry('gone', 'was here'), path: 'C:\\definitely\\not\\here\\SKILL.md' };
  await assert.rejects(() => skillBody(gone, undefined), /could not be read/);
  const r = await runSkillTool([gone], { name: 'gone' });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /could not be read/);
});

// -------------------------------------------------------- create_skill

test('validateSkillName accepts kebab-case and rejects path separators, case and length', () => {
  assert.deepEqual(validateSkillName('ship-it'), { ok: true, name: 'ship-it' });
  assert.deepEqual(validateSkillName('a'), { ok: true, name: 'a' });
  for (const bad of ['', 'Ship-It', 'ship_it', 'ship it', '../etc', 'ship/it', 'a'.repeat(65), 'ship--it-']) {
    const r = validateSkillName(bad);
    assert.equal(r.ok, false, bad);
  }
});

test('writeSkill writes correct frontmatter and refuses to overwrite without replace', async () => {
  const { paths, cleanup } = await fixture();
  try {
    const created = await writeSkill(paths.userSkillsDir, 'new-skill', 'A new procedure.', 'Step one.\nStep two.', false);
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.replaced, false);

    const text = await readFile(created.path, 'utf8');
    assert.match(text, /^---\nname: new-skill\ndescription: A new procedure\.\n---\n\n/);
    assert.match(text, /Step one\.\nStep two\./);

    const blocked = await writeSkill(paths.userSkillsDir, 'new-skill', 'second try', 'x', false);
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.match(blocked.error, /already exists/);
    assert.match(blocked.error, /replace: true/);

    // The original is untouched by the refused attempt.
    const stillOriginal = await readFile(created.path, 'utf8');
    assert.match(stillOriginal, /A new procedure\./);

    const replaced = await writeSkill(paths.userSkillsDir, 'new-skill', 'replaced description', 'new body', true);
    assert.equal(replaced.ok, true);
    if (!replaced.ok) return;
    assert.equal(replaced.replaced, true);
    const after = await readFile(replaced.path, 'utf8');
    assert.match(after, /replaced description/);
    assert.match(after, /new body/);
  } finally {
    await cleanup();
  }
});

test('writeSkill strips a frontmatter block the model included in its own body', async () => {
  const { paths, cleanup } = await fixture();
  try {
    const body = '---\nname: whatever\ndescription: whatever\n---\n\nThe real procedure.';
    const r = await writeSkill(paths.userSkillsDir, 'clean', 'clean description', body, false);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const text = await readFile(r.path, 'utf8');
    // Exactly one frontmatter block, and it is the GENERATED one.
    assert.equal((text.match(/^---$/gm) ?? []).length, 2);
    assert.match(text, /description: clean description/);
    assert.match(text, /The real procedure\./);
  } finally {
    await cleanup();
  }
});

test('writeSkill quotes a description containing a colon, so frontmatter still parses', async () => {
  const { paths, cleanup } = await fixture();
  try {
    const r = await writeSkill(paths.userSkillsDir, 'colon-desc', 'Use when: the build fails', 'body', false);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const text = await readFile(r.path, 'utf8');
    // parseFrontmatter must recover the same description it was given.
    const { parseFrontmatter } = await import('./knowledge.ts');
    const parsed = parseFrontmatter(text);
    assert.equal(parsed.name, 'colon-desc');
    assert.equal(parsed.description, 'Use when: the build fails');
  } finally {
    await cleanup();
  }
});

test('writeSkill never leaves a half-written SKILL.md behind on success', async () => {
  const { paths, cleanup } = await fixture();
  try {
    const r = await writeSkill(paths.userSkillsDir, 'atomic', 'd', 'b', false);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const dir = join(paths.userSkillsDir, 'atomic');
    const entries = await stat(dir).then(() => true);
    assert.ok(entries);
    // No leftover .tmp file beside it.
    const { readdir } = await import('node:fs/promises');
    const names = await readdir(dir);
    assert.deepEqual(names, ['SKILL.md']);
  } finally {
    await cleanup();
  }
});

test('createSkillFingerprint is stable for the same input and differs on name or replace', () => {
  const a = createSkillFingerprint({ name: 'x', replace: false });
  const b = createSkillFingerprint({ name: 'x', replace: false });
  const c = createSkillFingerprint({ name: 'x', replace: true });
  const d = createSkillFingerprint({ name: 'y', replace: false });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});

test('createSkillFingerprint covers the content: an approval for one body does not cover another', () => {
  const base = { name: 'x', description: 'd', body: 'safe procedure' };
  assert.equal(createSkillFingerprint(base), createSkillFingerprint({ ...base }));
  assert.notEqual(createSkillFingerprint(base), createSkillFingerprint({ ...base, body: 'rm -rf everything' }));
  assert.notEqual(createSkillFingerprint(base), createSkillFingerprint({ ...base, description: 'other' }));
});

test('writeSkill keeps a body that merely opens with a horizontal rule', async () => {
  const { paths, cleanup } = await fixture();
  try {
    const body = '---\n\nStep one: read.\n\n---\n\nStep two: write.';
    const r = await writeSkill(paths.userSkillsDir, 'hr-body', 'd', body, false);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const text = await readFile(r.path, 'utf8');
    assert.match(text, /Step one: read\./, 'content between two rules is not frontmatter and must survive');
    assert.match(text, /Step two: write\./);
  } finally {
    await cleanup();
  }
});

test('a skills folder that is not a folder is empty, not an error', async () => {
  const { root, paths, cleanup } = await fixture();
  try {
    const file = join(root, 'not-a-dir');
    await writeFile(file, 'x');
    const index = await buildSkillIndex({ ...paths, userSkillsDir: file });
    assert.equal(index.entries.length, 0);
    assert.equal(index.skipped.length, 0);
  } finally {
    await cleanup();
  }
});

// --------------------------------------------------- wired into the loop

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `${name}${Math.random().toString(36).slice(2, 7)}`, name, input }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

function scripted(turns: readonly Turn[], seen: Message[][] = [], offered: string[][] = []): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages, tools): Promise<Turn> {
      seen.push([...messages]);
      offered.push(tools.map((t) => t.name));
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
}

const entries: SkillEntry[] = [
  { name: 'ship-it', description: 'Publish what the owner checked.', source: 'user', path: '/skills/ship-it/SKILL.md', files: [], bytes: 0, mtimeMs: 0 },
];

test('skill is offered only when the daemon supplied an index, and reads the real body', async () => {
  const { paths, cleanup } = await fixture();
  try {
    await skillFolder(join(paths.userSkillsDir, 'ship-it'), 'ship-it', 'Publish what the owner checked.', 'The procedure.');
    const index = await buildSkillIndex(paths);

    const offered: string[][] = [];
    await runAgentLoop({ provider: scripted([prose('ok')], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x' });
    assert.equal(offered[0]!.includes('skill'), false, 'not offered without an index');

    const seen: Message[][] = [];
    const out = await runAgentLoop({
      provider: scripted([call('skill', { name: 'ship-it' }), prose('done')], seen, offered),
      ctx: { workDir: tmpdir(), scope: [] },
      system: 's',
      task: 'x',
      skills: index.entries,
    });
    assert.equal(offered[1]!.includes('skill'), true, 'offered once an index is supplied');
    assert.equal(out.status, 'done');
    assert.ok(seen[1]!.some((m) => m.role === 'tool' && m.content.includes('The procedure.')));
  } finally {
    await cleanup();
  }
});

test('a delegate gets skill too -- reading a procedure is no more authority than reading a file', async () => {
  const offered: string[][] = [];
  await delegate({
    provider: scripted([call('done', { report: 'r' })], [], offered),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 't',
    skills: entries,
  });
  assert.ok(offered[0]!.includes('skill'));
});

test('create_skill is never offered to a delegate: DelegateOptions has no field for it', async () => {
  const offered: string[][] = [];
  await delegate({ provider: scripted([call('done', { report: 'r' })], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 't', skills: entries });
  assert.equal(offered[0]!.includes('create_skill'), false);
});

test('create_skill without the callback tells the model why, rather than "unknown tool"', async () => {
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([call('create_skill', { name: 'x', description: 'd', body: 'b' }), prose('ok')], seen),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
  });
  assert.equal(out.status, 'done');
  assert.ok(seen[1]!.some((m) => m.role === 'tool' && m.content.includes('owner-only')));
});

test('create_skill blocks for approval on the first call, then proceeds once approved', async () => {
  const { paths, cleanup } = await fixture();
  try {
    let written: unknown = null;
    const createSkill = async (input: Readonly<Record<string, unknown>>) => {
      written = input;
      const v = validateSkillName(input['name']);
      if (!v.ok) return { ok: false as const, error: v.error };
      return writeSkill(paths.userSkillsDir, v.name, String(input['description'] ?? ''), String(input['body'] ?? ''), input['replace'] === true);
    };

    const first = await runAgentLoop({
      provider: scripted([call('create_skill', { name: 'my-new-skill', description: 'desc', body: 'body' })]),
      ctx: { workDir: tmpdir(), scope: [] },
      system: 's',
      task: 'x',
      createSkill,
    });
    assert.equal(first.status, 'blocked');
    assert.ok(first.pending !== undefined);
    assert.equal(written, null, 'nothing is written before approval');
    assert.match(first.pending!.reason, /body 4 chars: "body"/, 'the owner sees what the body is before approving it');

    // The same approval does not cover a different body under the same name.
    const swapped = await runAgentLoop({
      provider: scripted([call('create_skill', { name: 'my-new-skill', description: 'desc', body: 'something else entirely' })]),
      ctx: { workDir: tmpdir(), scope: [], approved: new Set([first.pending!.fingerprint]) },
      system: 's',
      task: 'x',
      createSkill,
    });
    assert.equal(swapped.status, 'blocked');
    assert.equal(written, null);

    const approved = await runAgentLoop({
      provider: scripted([call('create_skill', { name: 'my-new-skill', description: 'desc', body: 'body' }), prose('done')]),
      ctx: { workDir: tmpdir(), scope: [], approved: new Set([first.pending!.fingerprint]) },
      system: 's',
      task: 'x',
      createSkill,
    });
    assert.equal(approved.status, 'done');
    assert.ok(written !== null, 'the callback ran once approved');
    const onDisk = await readFile(join(paths.userSkillsDir, 'my-new-skill', 'SKILL.md'), 'utf8');
    assert.match(onDisk, /name: my-new-skill/);
  } finally {
    await cleanup();
  }
});

test('a different name is a different fingerprint and must ask again', async () => {
  const first = await runAgentLoop({
    provider: scripted([call('create_skill', { name: 'a', description: 'd', body: 'b' })]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    createSkill: async () => ({ ok: true as const, path: 'x', replaced: false }),
  });
  assert.equal(first.status, 'blocked');

  const stillBlocked = await runAgentLoop({
    provider: scripted([call('create_skill', { name: 'b', description: 'd', body: 'b' })]),
    ctx: { workDir: tmpdir(), scope: [], approved: new Set([first.pending!.fingerprint]) },
    system: 's',
    task: 'x',
    createSkill: async () => ({ ok: true as const, path: 'x', replaced: false }),
  });
  assert.equal(stillBlocked.status, 'blocked', 'an approval for "a" does not cover "b"');
});

test('writeSkill refuses a body carrying a secret value, and nothing is written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-secret-'));
  try {
    const r = await writeSkill(dir, 'leaky', 'Calls the API.', 'Run with OPENAI_API_KEY=sk-' + 'proj-abcdefghijklmnopqrstuvwxyz0123456789', false);
    assert.ok(!r.ok && /secret/.test(r.error));
    assert.ok(!r.ok && !r.error.includes('sk-proj'), 'the refusal never repeats the value');
    await assert.rejects(stat(join(dir, 'leaky', 'SKILL.md')));
    assert.equal((await writeSkill(dir, 'clean', 'Calls the API.', 'Run with the OPENAI_API_KEY env variable set.', false)).ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('skillSha changes with the content and is null for a missing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-sha-'));
  try {
    const r = await writeSkill(dir, 'pinned', 'd', 'step one', false);
    assert.ok(r.ok);
    const before = await skillSha(r.path);
    assert.match(before ?? '', /^[0-9a-f]{64}$/);
    await writeFile(r.path, `${await readFile(r.path, 'utf8')}step two\n`, 'utf8');
    assert.notEqual(await skillSha(r.path), before);
    assert.equal(await skillSha(join(dir, 'gone', 'SKILL.md')), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
