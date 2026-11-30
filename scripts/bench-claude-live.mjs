// Measures one small tool task through the REAL Claude CLI, live and not live.
//
// Spends the owner's subscription (a few small steps), so it is a script run
// by hand, never part of `npm test`:
//
//   $env:SENKA_REAL_CLI='1'; node --experimental-strip-types scripts/bench-claude-live.mjs
//
// Prints, per mode: wall time, CLI processes started, steps, and the time of
// each model step (from one tool result to the next tool call).
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWN_PROVIDERS, createProvider } from '../src/providers.ts';
import { Router } from '../src/router.ts';

const TASK =
  'Read a.txt, then read the file whose name a.txt contains, then read the file THAT one names. ' +
  'Then call done with the word you found in the last file. Do one read at a time: each name is only known after the previous read.';

async function once(live) {
  process.env.SENKA_CLAUDE_LIVE = live ? '1' : '0';
  const w = await mkdtemp(join(tmpdir(), 'senka-bench-'));
  await writeFile(join(w, 'a.txt'), 'b.txt\n');
  await writeFile(join(w, 'b.txt'), 'c.txt\n');
  await writeFile(join(w, 'c.txt'), 'PELICAN\n');
  const marks = [];
  const t0 = Date.now();
  const router = new Router([createProvider(KNOWN_PROVIDERS.find((p) => p.id === 'claude'))]);
  const r = await router.run({
    task: TASK,
    ctx: { workDir: w, scope: [] },
    system: 'You are a careful worker.',
    prefer: 'claude',
    onEvent: (e) => {
      if (e.type === 'tool' || e.type === 'result') marks.push({ t: Date.now() - t0, type: e.type, detail: String(e.detail).slice(0, 60) });
    },
  });
  const wall = Date.now() - t0;
  const steps = [];
  let last = 0;
  for (const m of marks) {
    if (m.type === 'tool' && (steps.length === 0 || marks[marks.indexOf(m) - 1]?.type === 'result')) steps.push(m.t - last);
    if (m.type === 'result') last = m.t;
  }
  return { live, wall, status: r.kind === 'completed' ? r.outcome.status : r.kind, report: r.kind === 'completed' ? String(r.outcome.report).slice(0, 80) : '', modelSteps: steps };
}

for (const live of [false, true]) {
  const r = await once(live);
  console.log(JSON.stringify(r));
}
process.exit(0);
