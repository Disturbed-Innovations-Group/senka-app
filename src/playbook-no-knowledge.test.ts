import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextEngine } from './context-engine.ts';
import type { ContextInput } from './context-service.ts';
import { LONG_WORK_RULE } from './no-prompt.ts';

// PLAN-playbooks, section 3: the brief must reach the worker even when
// knowledgeFor returns null. An existing session must still read live edits.
test('a Playbook brief stays live across turns without configured knowledge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-playbook-no-knowledge-'));
  try {
    const stateRoot = join(root, 'state');
    const workDir = join(root, 'repo');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const input: ContextInput = {
      options: {
        stateRoot,
        vault: null,
        vaultOff: { path: root, why: 'Vault disabled for this fixture' },
      },
      snap: {
        id: 'existing-playbook-session',
        workDir,
        playbookId: 'scripts',
        playbookPath: 'Saved script production',
        playbookBrief: 'SAVED-BRIEF-MUST-NOT-OVERRIDE-LIVE',
      },
      text: 'Continue with the selected script.',
      system: 'BASE-SYSTEM-MUST-REMAIN',
      firstTurn: false,
    };
    const saveBrief = async (brief: string): Promise<void> => {
      await writeFile(join(stateRoot, 'playbooks.json'), JSON.stringify([
        { id: 'scripts', name: 'Script production', parent: null, workDir, brief },
      ]), 'utf8');
    };
    const engine = new ContextEngine(input.options);

    await saveBrief('LIVE-BRIEF-BEFORE-EDIT');
    const before = await engine.prepare(input);
    await saveBrief('LIVE-BRIEF-AFTER-EDIT');
    const after = await engine.prepare(input);

    assert.match(before.system, /LIVE-BRIEF-BEFORE-EDIT/);
    assert.match(after.system, /LIVE-BRIEF-AFTER-EDIT/);
    assert.doesNotMatch(after.system, /LIVE-BRIEF-BEFORE-EDIT/);
    for (const result of [before, after]) {
      assert.match(result.system, /BASE-SYSTEM-MUST-REMAIN/);
      // Every Playbook carries it, whatever its own text says about its steps.
      assert.ok(result.system.includes(LONG_WORK_RULE));
      assert.doesNotMatch(result.system, /SAVED-BRIEF-MUST-NOT-OVERRIDE-LIVE/);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
