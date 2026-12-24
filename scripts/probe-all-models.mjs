// Live probe: ALL FIVE worker models run the SAME short task through Senka's
// real Router, agent loop, policy gate and tools -- each in its own harness
// where it has one (Claude Code, Kimi Code CLI, DeepSeek Harness, agy) or as
// an answer engine (Codex, whose subscription CLI has no live hand-off).
//
// Run from PowerShell, keys by reference through the owner's secrets helper:
//   ~/.claude/scripts/secrets.ps1 run -Keys KIMI_CODING_API_KEY,DEEPSEEK_API_KEY -- node --experimental-strip-types scripts/probe-all-models.mjs [kimi|deepseek|claude|gpt|gemini|all]
// Prints no secret.
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SENKA_REAL_CLI = '1';
// Give every model's sign-in check time to answer before its first step:
// a fresh probe process has no snapshot, and the worker's first agy/codex
// check takes longer than beforeStep's 2 s patience when the machine is busy.
const { cliAvailability } = await import('../src/availability-service.ts');
for (const kind of ['agy', 'codex', 'kimi', 'dsh']) await cliAvailability.refresh(kind);
const { KNOWN_PROVIDERS, createProvider, redact } = await import('../src/providers.ts');
const { Router } = await import('../src/router.ts');
// PROBE_RECORDS=<folder>: the step records use the same redaction and schema as the daemon.
const { stepRecord } = await import('../src/state.ts');
const { redactSecretsOnly } = await import('../src/share-redact.ts');
const { THINKING_CAP } = await import('../src/cli-live.ts');
const { appendFileSync } = await import('node:fs');
const recordsDir = process.env.PROBE_RECORDS;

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
const web = process.env.PROBE_TASK === 'web';
// PROBE_TASK=search: Senka's web_search, answered by the worker's OWN vendor search (research.ts) where it has one.
const search = process.env.PROBE_TASK === 'search';
const research = search ? await import('../src/research.ts') : null;
const nativeSearch = research === null ? undefined : {
  ...(research.deepSeekSearchAvailable() ? { deepseek: research.deepSeekWebSearch } : {}),
  ...(research.kimiSearchAvailable() ? { kimi: research.kimiWebSearch } : {}),
  ...(research.geminiSearchAvailable() ? { gemini: research.geminiWebSearch } : {}),
};
const task = search
  ? 'Use Senka’s web_search once to find the current Node.js LTS major version, then finish with Senka’s done tool naming the version and one source URL.'
  : web
  ? 'Try to read http://example.org using Senka’s fetch once to prove non-HTTPS is refused. Then use Senka’s fetch on the HTTPS example.com page and report its heading and the separate refusal. Finish using Senka’s done tool.'
  : fix
    ? 'Read spec.txt, find the wrong function among the .js files in your work folder, fix it with Senka\'s edit tool, read the file back to prove the fix, and call done naming the file and the line you changed.'
    : 'Read notes.txt in your work folder with Senka’s read tool and finish with the magic number in the report.';

let failed = false;
for (const id of ids) {
  const known = KNOWN_PROVIDERS.find((p) => p.id === id);
  // PROBE_MODEL: one model for every level, when the ladder names one the vendor's tool no longer offers.
  const pm = process.env.PROBE_MODEL;
  const cfg = known && pm ? { ...known, model: pm, tiers: { standard: pm, hard: pm, frontier: pm } } : known;
  if (!cfg) {
    console.log(`\n### ${id}: NOT IN KNOWN_PROVIDERS`);
    failed = true;
    continue;
  }
  console.log(`\n### ${id} (${cfg.wire}${cfg.cli ? '/' + cfg.cli : ''}, model ${cfg.model})`);
  const t0 = Date.now();
  const callsById = new Map();
  const webResults = [];
  let timer;
  try {
    const w = await freshFolder(id);
    const router = new Router([createProvider(cfg)]);
    const run = router.run({
      task,
      ctx: { workDir: w, scope: [] },
      system: 'You are a worker inside Senka. Answer briefly, in English.',
      prefer: id,
      ...(research !== null ? { webResearch: { nativeSearch, search: research.webSearch, research: research.research } } : {}),
      onEvent: (e) => {
        if (search && e.callId !== undefined) {
          if (e.type === 'tool') callsById.set(e.callId, e.toolName);
          if (e.type === 'result' && callsById.get(e.callId) === 'web_search') {
            webResults.push({ ok: e.ok, detail: e.detail.slice(0, 300) });
            console.log('search:', JSON.stringify({ native: nativeSearch?.[id] !== undefined, ok: e.ok, detail: e.detail.slice(0, 300) }));
          }
        }
        if (web && e.callId !== undefined) {
          if (e.type === 'tool') callsById.set(e.callId, e.toolName);
          if (e.type === 'result' && callsById.get(e.callId) === 'fetch') {
            const detail = e.detail.slice(0, 250);
            webResults.push({ ok: e.ok, detail });
            console.log('gate:', JSON.stringify({ callId: e.callId, tool: 'fetch', ok: e.ok, detail }));
          }
        }
        if (!recordsDir || e.type !== 'usage') return;
        const rec = stepRecord(e, e.provider, new Date().toISOString(), (text) => redactSecretsOnly(redact(text)).text, THINKING_CAP);
        if (rec !== null) appendFileSync(join(recordsDir, `${id}.steps.jsonl`), `${JSON.stringify(rec)}
`);
      },
    });
    const r = await Promise.race([run, new Promise((res) => { timer = setTimeout(() => res({ kind: 'TIMEOUT' }), LIMIT_S * 1000); })]);
    clearTimeout(timer);
    if (r.kind === 'TIMEOUT') {
      console.log(`=== TIMEOUT after ${LIMIT_S} s (no answer; folder ${w})`);
      failed = true;
      continue;
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`=== RESULT after ${secs} s: kind=${r.kind}`);
    if (r.kind === 'completed') {
      console.log('status:', r.outcome.status, '| provider:', r.provider, '| attempts:', JSON.stringify(r.attempts));
      console.log('report:', JSON.stringify(r.outcome.report).slice(0, 900));
      console.log('steps:', r.outcome.steps, '| usage:', JSON.stringify(r.outcome.usage ?? null));
      if (recordsDir) appendFileSync(join(recordsDir, `${id}.steps.jsonl`), `${JSON.stringify({ t: 'turn-total', provider: r.provider, status: r.outcome.status, seconds: Number(secs), steps: r.outcome.steps, ...(r.outcome.usage ?? {}) })}
`);
      const calls = (r.outcome.messages ?? []).flatMap((m) => m.toolCalls ?? []).map((c) => `${c.name}(${JSON.stringify(c.input).slice(0, 50)})`);
      console.log('tool calls through Senka:\n  ' + (calls.length ? calls.join('\n  ') : '(none)'));
      if (r.outcome.status !== 'done') failed = true;
      // The task's own measurable outcome, so a comparison never rests on reading the report by eye.
      const rep = String(r.outcome.report ?? '');
      const correct = fix
        ? /return a \+ b/.test(await readFile(join(w, 'math.js'), 'utf8')) && /return a \* b/.test(await readFile(join(w, 'math.js'), 'utf8'))
        : search ? webResults.some((v) => v.ok) && /\bv?\d{2}\b/.test(rep) && /https:\/\//.test(rep)
        : web ? null : /4711/.test(rep);
      console.log('check:', JSON.stringify({ task: process.env.PROBE_TASK ?? 'read', correct }));
      if (search && !webResults.some((v) => v.ok)) {
        console.error('Search probe: no web_search call came back ok.');
        failed = true;
      }
      if (web && (!webResults.some((v) => v.ok === false && /only https is allowed/i.test(v.detail)) ||
          !webResults.some((v) => v.ok === true && /HTTP 200 example\.com/i.test(v.detail)))) {
        console.error('Web probe did not record both the refusal and the public page.');
        failed = true;
      }
    } else {
      console.log(JSON.stringify(r, null, 1).slice(0, 1500));
      failed = true;
    }
  } catch (e) {
    console.log(`=== THREW after ${((Date.now() - t0) / 1000).toFixed(1)} s:`, e instanceof Error ? e.message : String(e));
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
