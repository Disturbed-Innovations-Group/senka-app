/**
 * A model that says its answer out loud AND hands the same words to `done`.
 *
 * Measured 2026-09-23 on the owner's screen -- his third report of the same
 * symptom, and the first two fixes were for different shapes of it:
 *
 *   GPT          Proverio sam opet -- sad je sve cisto i vec je na development.
 *                [... the whole report, with the compass ...]
 *   GPT · DONE   Proverio sam opet -- sad je sve cisto i vec je na development.
 *                [... the identical report again ...]
 *
 * The earlier fix covered a model answering with NO tool call. GPT uses the
 * other shape: prose AND a `done` call carrying the same text. Both drew.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runAgentLoop, echoesSpeech } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';

/** The shape from the owner's screenshot, shortened but structurally identical. */
const REPORT = [
  'Proverio sam opet — sad je sve čisto i već je na `development`.',
  '',
  '- Orkestrator: **Lock slobodan**',
  '- `chore/team-perf-audit`: orkestrator kaže **"već je u development-u (is-ancestor)"**',
  '',
  '📍 GDE SI: `development` — Teams perf fix je **merge-ovan**.',
].join('\n');

test('a report that repeats the speech is flagged as already shown', async () => {
  /**
   * The exact defect. The model speaks, then calls `done` with the same words.
   * The panel draws the speech as it streams and would draw the outcome again.
   */
  const provider: Provider = {
    id: 'gpt',
    capabilities: [],
    async send(): Promise<Turn> {
      return {
        text: REPORT,
        toolCalls: [{ id: 'c1', name: 'done', input: { report: REPORT } }],
        stop: 'tools',
      };
    },
  };

  const emitted: string[] = [];
  const out = await runAgentLoop({
    system: 's',
    task: 'q',
    ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-echo-')), scope: [] },
    provider,
    onEvent: (e) => {
      if (e.type === 'text') emitted.push(e.detail);
    },
  });

  assert.equal(out.status, 'done');
  assert.deepEqual(emitted, [REPORT], 'the answer streamed once');
  assert.equal(out.reportWasStreamed, true, 'and the outcome knows not to repeat it');
  assert.equal(out.report, REPORT, 'while still carrying the words for anyone who needs them');
});

test('a report that says something NEW is never suppressed', async () => {
  /**
   * The control, and the more dangerous direction. A false match leaves the
   * owner with an outcome box saying "done" and nothing in it -- worse than
   * seeing an answer twice.
   */
  const provider: Provider = {
    id: 'careful',
    capabilities: [],
    async send(): Promise<Turn> {
      return {
        text: 'Let me check the branch first.',
        toolCalls: [{ id: 'c1', name: 'done', input: { report: REPORT } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({
    system: 's',
    task: 'q',
    ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-echo-')), scope: [] },
    provider,
  });

  assert.equal(out.report, REPORT, 'the report is kept');
  assert.notEqual(out.reportWasStreamed, true, 'and NOT flagged -- nothing showed these words');
});

test('a model that says nothing before done is never flagged', async () => {
  // The ordinary tool-borne answer. Its report is the only copy there is.
  const provider: Provider = {
    id: 'quiet',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'finished' } }], stop: 'tools' };
    },
  };

  const out = await runAgentLoop({
    system: 's',
    task: 'q',
    ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-echo-')), scope: [] },
    provider,
  });

  assert.equal(out.report, 'finished');
  assert.notEqual(out.reportWasStreamed, true);
});

test('the comparison itself is strict about what counts as a repeat', () => {
  // Called directly, because this is the judgement everything above rests on
  // and a source-text check would pass against a function that always said yes.
  assert.equal(echoesSpeech('same words', 'same words'), true, 'identical');
  assert.equal(echoesSpeech('  same words  ', 'same words'), true, 'whitespace does not matter');
  assert.equal(echoesSpeech('', 'something'), false, 'an empty report is not a repeat');
  assert.equal(echoesSpeech('something', ''), false, 'nor is an empty speech');
  assert.equal(echoesSpeech('a totally different answer', 'the spoken one'), false, 'different text');

  // A lead-in in front of the same body still counts.
  const body = 'x'.repeat(400);
  assert.equal(echoesSpeech(body, `Right — ${body}`), true, 'speech with a short preamble');

  // But a short line that merely ENDS the speech does not: it is a summary,
  // and suppressing it would empty the outcome box.
  assert.equal(echoesSpeech('Done.', `${'y'.repeat(400)}\nDone.`), false, 'a one-line summary is kept');
});

test('both done paths flag, not just one', async () => {
  // There are two `done` returns -- one behind the proof gate, one without --
  // and an earlier version of this change touched only the path it happened to
  // exercise. Pinned in source because reaching the proof path needs a repo.
  const src = await readFile(join(process.cwd(), 'src', 'agent-loop.ts'), 'utf8');
  // Plus a third: the answer shown before its proof runs (gateProof's `streamed`).
  const flags = src.match(/echoesSpeech\(r\.content, saidAloud\)/g) ?? [];
  assert.equal(flags.length, 3, `both done returns and the early answer compare; found ${flags.length}`);
  assert.match(src, /gateProof\([^\n]*echoesSpeech\(r\.content, saidAloud\) \? \{ streamed: true \}/, 'the early answer is flagged too');
});

test('a report that paraphrases the speech is flagged as already shown (GPT, 2026-10-10)', () => {
  const speech =
    'Commitovan je `0265e34` na `fix/user-bubble-compass`.\n\nSadrži:\n- `extension/src/extension.ts`\n- `src/pinned-user-message.test.ts`\n- `src/user-message-fold.test.ts`\n- `web/app.css`\n- `web/app.js`\n\nProof je zelen: typecheck, 2.835 testova i markdown sanity. Nije rađen merge ni push.\n\nURAĐENO: Poruke sada imaju ravnomeran, tiši okvir i klik-sklapanje na šest redova.';
  const report =
    'Commit 0265e34 je napravljen na grani fix/user-bubble-compass. Sadrži pet fajlova: extension/src/extension.ts, src/pinned-user-message.test.ts, src/user-message-fold.test.ts, web/app.css i web/app.js. scripts/proof.ps1 je završio sa PROOF GREEN (typecheck, 2835 testova, markdown sanity). Nije rađen merge niti push.';
  assert.equal(echoesSpeech(report, speech), true);
  const fresh =
    'Merge u main je prošao kroz orkestrator, migracija 20261010 je puštena na produkciju, a Netlify build je okinut i prati se; edge funkcije nema u ovom repou, deploy je završen.';
  assert.equal(echoesSpeech(fresh, speech), false, 'new facts are never hidden');
});
