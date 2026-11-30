/**
 * The commands, offered rather than remembered.
 *
 * A skill fires on `/name` or on a phrase buried inside its own description.
 * The status endpoint reported a COUNT -- enough to know the layer is working
 * and useless for everything else -- so someone who could not see the list had
 * to remember which words trigger which behaviour. A skill nobody can name is
 * a skill that never runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-cmd-'));

const quiet: Provider = {
  id: 'alpha',
  capabilities: [],
  async send(): Promise<Turn> {
    return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
  },
};

/** A knowledge directory with the skills written for this test. */
async function knowledge(skills: Record<string, string>): Promise<{
  rulesFile: string;
  memoryDir: string;
  skillsDir: string;
}> {
  const dir = await root();
  const rulesFile = join(dir, 'CLAUDE.md');
  const memoryDir = join(dir, 'memory');
  const skillsDir = join(dir, 'skills');

  await writeFile(rulesFile, '# rules\n\nSome rules.\n', 'utf8');
  await mkdir(memoryDir, { recursive: true });
  await mkdir(skillsDir, { recursive: true });

  for (const [name, description] of Object.entries(skills)) {
    await mkdir(join(skillsDir, name), { recursive: true });
    await writeFile(
      join(skillsDir, name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nWhat to do.\n`,
      'utf8',
    );
  }

  return { rulesFile, memoryDir, skillsDir };
}

interface StatusJson {
  readonly knowledge: {
    readonly skills: number;
    readonly commands: readonly { readonly name: string; readonly summary: string }[];
  } | null;
  readonly snapshot: { readonly parts: Record<string, 'fresh' | 'stale' | 'pending'> };
}

/**
 * The status read the panel would eventually show: polled until the knowledge
 * part has been BUILT, not taken from the first answer. /api/status is
 * stale-while-revalidate (status-snapshot.ts): a cold read waits at most
 * STATUS_COLD_WAIT_MS and then serves the part's empty value -- `knowledge:
 * null` -- with parts.knowledge 'pending' or 'stale'. Measured 2026-10-10 with
 * six copies of this file running at once: the skills read took longer than
 * that, the first answer carried `knowledge: null`, and every assertion below
 * failed on a value that was never loaded. 'fresh' means this very value was
 * read from disk for the current state -- the thing each test checks.
 */
async function freshStatus(port: number): Promise<StatusJson> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const s = (await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as StatusJson;
    if (s.snapshot.parts['knowledge'] === 'fresh') return s;
    if (Date.now() > deadline) assert.fail(`the knowledge part never became fresh (last: ${s.snapshot.parts['knowledge']})`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function statusWith(skills: Record<string, string>): Promise<StatusJson> {
  const paths = await knowledge(skills);
  const daemon = new Daemon({
    port: 0,
    stateRoot: await root(),
    providers: [quiet],
    system: 's',
    knowledge: paths,
  });
  const { port, close } = await daemon.start();
  try {
    return await freshStatus(port);
  } finally {
    await close();
  }
}

test('every skill is reported by NAME, not only counted', async () => {
  const s = await statusWith({
    preview: 'Bring up the preview server.',
    crta: 'Publish what the owner checked.',
    sol: 'Delegate a task to Codex.',
  });

  assert.equal(s.knowledge?.skills, 3);
  assert.deepEqual(
    s.knowledge?.commands.map((c) => c.name),
    ['crta', 'preview', 'sol'],
    'named, and in a stable order someone can scan',
  );
});

test('the description is cut to one line, at a sentence rather than a character count', async () => {
  // These run to several sentences and name every trigger phrase, which is
  // right for the model and far too much for a list someone is scanning.
  const s = await statusWith({
    preview:
      'Bring up ONE server showing every active branch merged. The user remembers no commands. ' +
      'Trigger: the user says "preview server", "digni preview", "pokreni preview" or /preview.',
  });

  const summary = s.knowledge?.commands[0]?.summary ?? '';
  assert.equal(summary, 'Bring up ONE server showing every active branch merged.');
  assert.ok(!summary.includes('Trigger'), 'the trigger list is not in the line');
  assert.ok(summary.endsWith('.'), 'it ends where the author ended a thought');
});

test('a description with no sentence break is truncated with a mark, not cut mid-word silently', async () => {
  const long = `Do the thing ${'and then some more '.repeat(20)}`;
  const s = await statusWith({ verbose: long });

  const summary = s.knowledge?.commands[0]?.summary ?? '';
  assert.ok(summary.length <= 140, `kept short (got ${summary.length})`);
  assert.ok(summary.endsWith('…'), 'and says it was cut');
});

test('a one-sentence description is carried whole', async () => {
  const s = await statusWith({ crta: 'Publish what the owner checked.' });
  assert.equal(s.knowledge?.commands[0]?.summary, 'Publish what the owner checked.');
});

test('newlines in a description do not break the line', async () => {
  // Frontmatter is one line by construction, but a folded YAML scalar or an
  // edited file can still produce them. A summary with a newline in it makes
  // one row of the list two.
  const s = await statusWith({ odd: 'First part   and second part.' });
  const summary = s.knowledge?.commands[0]?.summary ?? '';
  assert.ok(!summary.includes('\n'));
  assert.ok(!/ {2}/.test(summary), 'and runs of whitespace are collapsed');
});

test('no knowledge configured means no commands, not an empty list that looks broken', async () => {
  const daemon = new Daemon({ port: 0, stateRoot: await root(), providers: [quiet], system: 's' });
  const { port, close } = await daemon.start();
  try {
    // Fresh, too: before the part is built `knowledge` is null for every
    // daemon, so a first answer would pass here whatever was configured.
    const s = await freshStatus(port);
    assert.equal(s.knowledge, null);
  } finally {
    await close();
  }
});
