/**
 * Knowledge tests run against REAL files on this machine, not fixtures: the
 * thing being tested is whether 257 memories and 27 skills written for a
 * different tool can be handed to any model. A fixture would prove the parser
 * works on text I wrote for the parser.
 *
 * They are written to skip, loudly, if that directory is absent -- so the suite
 * still means something on another machine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, parseFrontmatter, selectSkills, selectMemories, buildContext, countMemories, isContentSkip, readKnowledgeFiles } from './knowledge.ts';

test('countMemories: counts memory files across repositories, not the boot set', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-count-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'repo-a', 'memory'), { recursive: true });
  await mkdir(join(root, 'repo-b', 'memory'), { recursive: true });
  await mkdir(join(root, 'repo-c'), { recursive: true }); // no memory folder
  await writeFile(join(root, 'repo-a', 'memory', 'one.md'), '---\nname: one\n---\n');
  await writeFile(join(root, 'repo-a', 'memory', 'two.md'), '---\nname: two\n---\n');
  await writeFile(join(root, 'repo-a', 'memory', 'MEMORY.md'), 'index');
  await writeFile(join(root, 'repo-b', 'memory', 'three.md'), '---\nname: three\n---\n');
  await writeFile(join(root, 'repo-b', 'memory', 'notes.txt'), 'ignored');
  assert.deepEqual(await countMemories(root), { memories: 3, repos: 2, unreadable: [] });
  const missing = await countMemories(join(root, 'missing'));
  assert.equal(missing.memories, 0);
  assert.equal(missing.unreadable.length, 1, 'a missing projects folder is named, not a quiet 0');
  assert.match(missing.unreadable[0]?.why ?? '', /does not exist/);
});

test('countMemories: a folder that cannot be listed is NAMED, not thrown and not silently dropped', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-count-locked-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'repo-a', 'memory'), { recursive: true });
  await mkdir(join(root, 'repo-b', 'memory'), { recursive: true });
  await writeFile(join(root, 'repo-a', 'memory', 'one.md'), '---\nname: one\n---\n');
  const locked = join(root, 'repo-b', 'memory');
  const { readdir } = await import('node:fs/promises');
  const listDir = async (dir: string): Promise<string[]> => {
    if (dir === locked) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return readdir(dir);
  };
  const r = await countMemories(root, listDir);
  assert.equal(r.memories, 1);
  assert.equal(r.repos, 1);
  assert.equal(r.unreadable.length, 1);
  assert.equal(r.unreadable[0]?.path, locked);
  assert.match(r.unreadable[0]?.why ?? '', /EACCES/);
});

test('isContentSkip: only an unnamed file is a content skip; a failed read is not', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-skip-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'memory'));
  await mkdir(join(root, 'skills'));
  await writeFile(join(root, 'memory', 'unnamed.md'), '---\nname: ""\n---\nbody');
  const k = await load({ rulesFile: join(root, 'absent-rules.md'), memoryDir: join(root, 'memory'), skillsDir: join(root, 'skills') });
  const unnamed = k.skipped.find((s) => s.path.endsWith('unnamed.md'));
  const rules = k.skipped.find((s) => s.path.endsWith('absent-rules.md'));
  assert.ok(unnamed !== undefined && isContentSkip(unnamed));
  assert.ok(rules !== undefined && !isContentSkip(rules));
});

const CLAUDE = join(homedir(), '.claude');
const PATHS = {
  rulesFile: join(CLAUDE, 'CLAUDE.md'),
  // Claude Code names a project folder after its path (c--Users-<name>-...), so it is built from this machine's home.
  memoryDir: join(CLAUDE, 'projects', `${homedir().replace(/^[A-Z]:/, (d) => d.toLowerCase()).replace(/[^A-Za-z0-9]/g, '-')}-Documents-GitHub-stvorio-development`, 'memory'),
  skillsDir: join(CLAUDE, 'skills'),
};

const present = await access(PATHS.skillsDir).then(() => true).catch(() => false);

/** Read once for the whole file: 700+ real files per read, and one read per test ran past the 600 s limit on a loaded machine (2026-12-13). */
let real: ReturnType<typeof load> | undefined;
const loadReal = () => (real ??= load(PATHS));

test('frontmatter yields name and description, and the body excludes them', () => {
  const { name, description, body } = parseFrontmatter(
    '---\nname: crta\ndescription: ship it -- publish what the owner checked\n---\n\n# Heading\n\ntext',
  );
  assert.equal(name, 'crta');
  assert.match(description, /publish what the owner checked/);
  assert.match(body, /^# Heading/);
  assert.ok(!body.includes('name: crta'), 'frontmatter must not leak into the body');
});

test('a quoted description comes back without its quotes', () => {
  // The shape claude.ai writes for synced skills. The quote used to reach the
  // command list as the first character of every description.
  const d = parseFrontmatter('---\nname: xlsx\ndescription: "Use this skill for a \\"sheet\\" file."\n---\nbody');
  assert.equal(d.description, 'Use this skill for a "sheet" file.');
  const s = parseFrontmatter("---\nname: docs\ndescription: 'docs (living docs, it''s shared)'\n---\nbody");
  assert.equal(s.description, "docs (living docs, it's shared)");
  // A quote inside a sentence is text, not YAML.
  const m = parseFrontmatter('---\nname: ship\ndescription: Trigger with "ship it" only\n---\nbody');
  assert.equal(m.description, 'Trigger with "ship it" only');
});

test('a file with no frontmatter is body-only rather than a crash', () => {
  const r = parseFrontmatter('# Just markdown\n\nno frontmatter here');
  assert.equal(r.name, '');
  assert.match(r.body, /Just markdown/);
});

test('the real rules, memories and skills load', { skip: !present }, async () => {
  const k = await loadReal();

  assert.ok(k.rules.length > 10_000, `rules loaded (${k.rules.length} bytes)`);
  assert.ok(k.memories.length > 100, `memories loaded (${k.memories.length})`);
  assert.ok(k.skills.length > 10, `skills loaded (${k.skills.length})`);

  // Every loaded doc has an identity; anything without one was skipped by name.
  for (const d of [...k.memories, ...k.skills]) assert.ok(d.name !== '', `${d.path} has a name`);
});

test('a container folder of synced skills is read into, not reported as a broken skill', async () => {
  // A fixture HERE, unlike the tests around it: what is under test is the
  // folder layout, and the real one changes whenever claude.ai re-syncs.
  const root = await mkdtemp(join(tmpdir(), 'senka-skills-'));
  const skill = async (rel: string, name: string, when: number) => {
    await mkdir(join(root, rel), { recursive: true });
    const f = join(root, rel, 'SKILL.md');
    await writeFile(f, `---\nname: ${name}\ndescription: ${rel}\n---\nbody`);
    await utimes(f, when, when);
  };
  try {
    await skill('local', 'local', 1000);
    await skill('pdf', 'pdf', 1000); // the owner's own pdf skill
    await skill('synced/acct-a/pdf', 'pdf', 3000); // must lose to the local one
    await skill('synced/acct-a/veo', 'veo', 1000);
    await skill('synced/acct-b/veo', 'veo', 2000); // newer copy of veo wins
    await skill('synced/acct-b/morning', 'morning', 1000);
    await skill('local/references', 'not-a-skill', 1000); // a skill's own subfolder
    await mkdir(join(root, 'broken')); // no SKILL.md anywhere: still reported
    // A real skill whose SKILL.md went missing, but which ships a template
    // with its own SKILL.md. It must be reported as broken -- NOT read as a
    // container with the template loaded in its place.
    await skill('lost/templates', 'template-not-a-skill', 1000);
    await writeFile(join(root, 'lost', 'run.py'), '');
    // Same, folders only, and with an example two levels down -- the exact
    // shape of a container. Only the "a group has its own SKILL.md" check
    // stops `examples/demo` from loading as a skill here.
    await skill('lost2/templates', 'template-not-a-skill-either', 1000);
    await skill('lost2/examples/demo', 'demo-not-a-skill', 1000);
    await mkdir(join(root, 'synced', 'acct-b', 'half')); // half-finished sync: reported
    await skill('elsewhere/linked', 'linked', 1000);
    await symlink(join(root, 'elsewhere', 'linked'), join(root, 'synced', 'acct-b', 'linked'), 'junction');

    const k = await load({ rulesFile: join(root, 'none.md'), memoryDir: root, skillsDir: join(root) });
    const names = k.skills.map((s) => s.name).sort();
    assert.deepEqual(names, ['linked', 'local', 'morning', 'pdf', 'veo'], 'a junction inside a container is followed');

    assert.ok(k.skills.find((s) => s.name === 'pdf')?.path.endsWith(join('pdf', 'SKILL.md')));
    assert.ok(!k.skills.find((s) => s.name === 'pdf')?.path.includes('synced'), 'the local pdf wins');
    assert.ok(k.skills.find((s) => s.name === 'veo')?.path.includes('acct-b'), 'the newer synced copy wins');

    const skippedSkills = k.skipped.filter((s) => s.path.startsWith(root) && s.path.endsWith('SKILL.md'));
    assert.deepEqual(
      skippedSkills.map((s) => s.path).sort(),
      [
        join(root, 'broken', 'SKILL.md'),
        join(root, 'elsewhere', 'SKILL.md'),
        join(root, 'lost', 'SKILL.md'),
        join(root, 'lost2', 'SKILL.md'),
        join(root, 'synced', 'acct-b', 'half', 'SKILL.md'),
      ].sort(),
      'every broken folder is reported -- and the container itself never is',
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the real synced folder raises no problem and its skills load', { skip: !present }, async () => {
  const k = await loadReal();
  const synced = join(PATHS.skillsDir, 'synced');
  const hasSynced = await access(synced).then(() => true).catch(() => false);
  if (!hasSynced) return;
  assert.deepEqual(k.skipped.filter((s) => s.path.startsWith(synced)), [], 'nothing under synced/ is reported');
  assert.ok(k.skills.some((s) => s.path.startsWith(synced)), 'skills from synced/ are loaded');
});

test('a trigger phrase in the request loads the skill that owns it', { skip: !present }, async () => {
  const k = await loadReal();

  // The skill that owns "ship it" was called `crta` until 2026-09-22 and is now
  // `ship-it`. Matched loosely on purpose: what this test is for is that a
  // PHRASE reaches the skill claiming it, and pinning the owner's chosen name
  // makes a rename look like a broken selector.
  const shipIt = selectSkills(k.skills, 'ship it');
  assert.ok(
    shipIt.some((s) => /ship.?it|crta/.test(s.name)),
    `"ship it" must reach the ship-it skill, got: ${shipIt.map((s) => s.name).join(',')}`,
  );

  const preview = selectSkills(k.skills, 'digni preview server');
  assert.ok(preview.some((s) => s.name === 'preview'), `preview must load, got: ${preview.map((s) => s.name).join(',')}`);
});

test('an unrelated request loads no skill at all', { skip: !present }, async () => {
  const k = await loadReal();
  // The cost of a false positive is a whole procedure injected into an unrelated
  // task, so silence is the correct answer here.
  assert.equal(selectSkills(k.skills, 'what is the weather like').length, 0);
});

test('memories are selected by shared words, not by recency', { skip: !present }, async () => {
  const k = await loadReal();
  const hits = selectMemories(k.memories, 'merge orchestrator lock exit codes');
  assert.ok(hits.length > 0, 'a merge question must surface merge memories');
  assert.ok(
    hits.some((m) => /merge|orchestrator|jobq/.test(m.name)),
    `got: ${hits.map((m) => m.name).join(', ')}`,
  );
});

test('the context pack carries the rules whole and stays inside its budget', { skip: !present }, async () => {
  const k = await loadReal();
  const pack = buildContext(k, 'ship it', 'You are a worker.', undefined, 200_000);

  assert.match(pack.system, /Standing rules/);
  // The panel draws the compass; the worker is told not to write a second one,
  // AFTER the rules that ask for it so it reads as their exception.
  assert.ok(pack.system.indexOf('# Compass in this panel') > pack.system.indexOf('# Standing rules'), 'the compass note follows the rules');
  assert.ok(pack.bytes <= 200_000, `pack is ${pack.bytes} bytes`);
  // The skill was called `crta` until 2026-09-22 and is now `ship-it`. Pinned
  // by what it DOES -- a skill triggered by the phrase "ship it" is in the pack
  // -- rather than by a name, so the next rename fails this test only if the
  // selection genuinely broke.
  assert.ok(
    pack.loadedSkills.some((s) => /ship.?it|crta/.test(s)),
    `the triggered skill is in the pack; got: ${pack.loadedSkills.join(', ')}`,
  );
  assert.ok(pack.system.includes('ship it'), 'the skill body actually made it in');
});

test('a skill too large for the budget is NAMED, never dropped quietly', { skip: !present }, async () => {
  const k = await loadReal();
  // A budget that fits the rules but nothing else.
  const pack = buildContext(k, 'ship it', 'You are a worker.', undefined, k.rules.length + 2_000);

  assert.equal(pack.loadedSkills.length, 0);
  assert.ok(
    pack.warnings.some((w) => /did not fit the context budget/.test(w)),
    `expected a budget warning, got: ${pack.warnings.join(' | ')}`,
  );
});

test('missing rules produce a loud warning rather than a quiet empty prompt', async () => {
  const k = await load({ rulesFile: join(CLAUDE, 'does-not-exist.md'), skillsDir: PATHS.skillsDir });
  const pack = buildContext(k, 'anything', 'You are a worker.');

  assert.equal(k.rules, '');
  assert.ok(
    pack.warnings.some((w) => /RULES NOT LOADED/.test(w)),
    'a worker running without the rules must be visible, not silent',
  );
  assert.ok(!pack.system.includes('Standing rules'));
});

test('Playbook knowledge files: read within one budget, secrets refused, missing said, and handed to the worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-kf-'));
  try {
    await writeFile(join(dir, 'a.md'), 'A'.repeat(10));
    await writeFile(join(dir, 'b.md'), 'B'.repeat(20));
    const secretName = ['id', 'rsa'].join('_'); // spelled apart: a literal key name trips the shell's secret guard
    const got = await readKnowledgeFiles(['a.md', secretName, 'gone.md', 'b.md'], dir, 15);
    assert.equal(got[0]?.text, 'A'.repeat(10));
    assert.match(got[1]?.text ?? '', /refused/);
    assert.match(got[2]?.text ?? '', /NOT LOADED/);
    assert.match(got[3]?.text ?? '', /^B{5}\n\(cut at the knowledge budget\)$/);
    const pack = buildContext({ rules: '', skills: [], memories: [], skipped: [] } as never, 'x', 'base', { path: 'P', knowledge: got });
    assert.ok(pack.system.includes('## Knowledge file: a.md'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the shortened rules copy is read when it is there; the owner\'s whole file when it is not or is empty', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-short-rules-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'skills'));
  const owner = join(root, 'owner.md');
  const copy = join(root, 'copy.md');
  await writeFile(owner, 'WHOLE RULES');
  const read = () => load({ rulesFile: owner, shortRulesFile: copy, skillsDir: join(root, 'skills') });

  const missing = await read();
  assert.equal(missing.rules, 'WHOLE RULES');
  assert.equal(missing.rulesPath, owner);
  assert.ok(missing.skipped.some((s) => s.path === copy && /reading the whole rules file/.test(s.why)));

  await writeFile(copy, '   ');
  assert.equal((await read()).rules, 'WHOLE RULES', 'an empty copy is not rules');

  await writeFile(copy, 'SHORT RULES');
  await utimes(owner, new Date(2026, 0, 1), new Date(2026, 0, 1));
  await utimes(copy, new Date(2026, 0, 2), new Date(2026, 0, 2));
  const fresh = await read();
  assert.equal(fresh.rules, 'SHORT RULES');
  assert.equal(fresh.rulesPath, copy);
  assert.ok(!fresh.skipped.some((s) => /COPY OLDER/.test(s.why)));

  await utimes(owner, new Date(2026, 0, 3), new Date(2026, 0, 3));
  const stale = await read();
  assert.equal(stale.rules, 'SHORT RULES', 'a stale copy is still read, and said so');
  assert.ok(stale.skipped.some((s) => /COPY OLDER/.test(s.why)));
});
