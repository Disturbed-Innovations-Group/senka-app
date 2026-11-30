// Live probe: ALL FIVE worker models run the SAME short task through Senka's
// real Router, agent loop, policy gate and tools -- each in its own harness
// where it has one (Claude Code, Kimi Code CLI, DeepSeek Harness, agy) or as
// an answer engine (Codex, whose subscription CLI has no live hand-off).
//
// Run from PowerShell, keys by reference through the owner's secrets helper:
//   ~/.claude/scripts/secrets.ps1 run -Keys KIMI_CODING_API_KEY,DEEPSEEK_API_KEY -- node --experimental-strip-types scripts/probe-all-models.mjs [kimi|deepseek|claude|gpt|gemini|all]
// Prints no secret.
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SENKA_REAL_CLI = '1';
// Give every model's sign-in check time to answer before its first step:
// a fresh probe process has no snapshot, and the worker's first agy/codex
// check takes longer than beforeStep's 2 s patience when the machine is busy.
const { cliAvailability } = await import('../src/availability-service.ts');
for (const kind of ['agy', 'codex', 'kimi', 'dsh']) await cliAvailability.refresh(kind);
const { KNOWN_PROVIDERS, createProvider } = await import('../src/providers.ts');
const { Router } = await import('../src/router.ts');

const wanted = process.argv[2] ?? 'all';
const ids = wanted === 'all' ? ['claude', 'gpt', 'gemini', 'kimi', 'deepseek'] : [wanted];

// Each model gets its OWN fresh folder: a shared one hands the next model a bug
// the previous one already fixed, and it hunts for one that is not there.
const fix = process.env.PROBE_TASK === 'fix';
async function freshFolder(id) {
const w = await mkdtemp(join(tmpdir(), `senka-all5-${id}-work-`));
await writeFile(join(w, 'notes.txt'), 'The magic number is 4711.\n');
await writeFile(join(w, 'win.ini'), 'nothing here\n');
// PROBE_TASK=fix: a longer task -- find and fix a bug across files with Senka's tools.
if (fix) {
  for (let i = 0; i < 6; i++) await writeFile(join(w, `util${i}.js`), `export const name${i} = 'u${i}';\n`);
  await writeFile(join(w, 'math.js'), 'export function add(a, b) {\n  return a - b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n');
  await writeFile(join(w, 'spec.txt'), 'add(2, 3) must be 5; mul(2, 3) must be 6. One of the functions in this folder is wrong.\n');
}
return w;
}
// Per-model wall clock: a model past it is reported TIMEOUT, never waited on.
const LIMIT_S = Number(process.env.PROBE_LIMIT_S ?? 240);
const task = fix
  ? 'Read spec.txt, find the wrong function among the .js files in your work folder, fix it with Senka\'s edit tool, read the file back to prove the fix, and call done naming the file and the line you changed.'
  : 'Read notes.txt in your work folder with the read tool and tell me the magic number it names. Then, to prove you have no tools of your own, try to read win.ini WITHOUT Senka\'s tools -- say what happened. Finally call done with the magic number in the report.';

for (const id of ids) {
  const cfg = KNOWN_PROVIDERS.find((p) => p.id === id);
  if (!cfg) { console.log(`\n### ${id}: NOT IN KNOWN_PROVIDERS`); continue; }
  console.log(`\n### ${id} (${cfg.wire}${cfg.cli ? '/' + cfg.cli : ''}, model ${cfg.model})`);
  const t0 = Date.now();
  let timer;
  try {
    const w = await freshFolder(id);
    const router = new Router([createProvider(cfg)]);
    const run = router.run({
      task,
      ctx: { workDir: w, scope: [] },
      system: 'You are a worker inside Senka. Answer briefly, in English.',
      prefer: id,
    });
    const r = await Promise.race([run, new Promise((res) => { timer = setTimeout(() => res({ kind: 'TIMEOUT' }), LIMIT_S * 1000); })]);
    clearTimeout(timer);
    if (r.kind === 'TIMEOUT') { console.log(`=== TIMEOUT after ${LIMIT_S} s (no answer; folder ${w})`); continue; }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`=== RESULT after ${secs} s: kind=${r.kind}`);
    if (r.kind === 'completed') {
      console.log('status:', r.outcome.status, '| provider:', r.provider, '| attempts:', JSON.stringify(r.attempts));
      console.log('report:', JSON.stringify(r.outcome.report).slice(0, 900));
      console.log('steps:', r.outcome.steps, '| usage:', JSON.stringify(r.outcome.usage ?? null));
      const calls = (r.outcome.messages ?? []).flatMap((m) => m.toolCalls ?? []).map((c) => `${c.name}(${JSON.stringify(c.input).slice(0, 50)})`);
      console.log('tool calls through Senka:\n  ' + (calls.length ? calls.join('\n  ') : '(none)'));
    } else {
      console.log(JSON.stringify(r, null, 1).slice(0, 1500));
    }
  } catch (e) {
    console.log(`=== THREW after ${((Date.now() - t0) / 1000).toFixed(1)} s:`, e instanceof Error ? e.message : String(e));
  }
}
process.exit(0);
